-- ArthNex Final Hardening — M-02: Durable Brevo Notification Retry Queue
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-009.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.
--
-- Security: Contains NO email addresses, API keys, raw provider bodies, or
-- financial amounts. Access is revoked from PUBLIC, anon, and authenticated;
-- only server-side service_role / privileged backend workers may operate on it.

BEGIN;

CREATE TABLE IF NOT EXISTS public.notification_retry_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  notification_type text NOT NULL CHECK (
    notification_type IN ('msme_deadline_alert_15d', 'msme_deadline_alert_5d')
  ),
  alert_tier text NOT NULL CHECK (alert_tier IN ('5-day', '15-day')),
  as_of_date date NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'delivered', 'dead_letter', 'delivery_unknown')
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1 AND max_attempts <= 10),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  worker_claim_token uuid,
  last_failure_category text,
  last_http_status integer,
  last_error_code text,
  provider_message_id text,
  operator_reconciled_at timestamptz,
  operator_reconciled_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_retry_queue_company_invoice_fk
    FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT notification_retry_queue_http_status_chk
    CHECK (last_http_status IS NULL OR (last_http_status >= 100 AND last_http_status <= 599)),
  CONSTRAINT notification_retry_queue_attempt_bounds_chk
    CHECK (attempt_count <= max_attempts + 1)
);

CREATE INDEX IF NOT EXISTS idx_notification_retry_queue_due
  ON public.notification_retry_queue (status, next_attempt_at)
  WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_notification_retry_queue_company_status
  ON public.notification_retry_queue (company_id, status);

ALTER TABLE public.notification_retry_queue ENABLE ROW LEVEL SECURITY;

-- Fail-closed: no browser/anon/authenticated access whatsoever
REVOKE ALL ON public.notification_retry_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notification_retry_queue TO service_role;

-- 1. Idempotent enqueue (never creates duplicate rows for the same idempotency_key)
CREATE OR REPLACE FUNCTION public.enqueue_notification_retry(
  p_idempotency_key text,
  p_company_id uuid,
  p_invoice_id uuid,
  p_notification_type text,
  p_alert_tier text,
  p_as_of_date date,
  p_initial_status text DEFAULT 'pending',
  p_next_attempt_at timestamptz DEFAULT now(),
  p_failure_category text DEFAULT NULL,
  p_http_status integer DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_max_attempts integer DEFAULT 5
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_initial_status NOT IN ('pending', 'delivery_unknown', 'dead_letter') THEN
    RAISE EXCEPTION 'Invalid initial queue status: %', p_initial_status
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.notification_retry_queue (
    idempotency_key,
    company_id,
    invoice_id,
    notification_type,
    alert_tier,
    as_of_date,
    status,
    attempt_count,
    max_attempts,
    next_attempt_at,
    last_failure_category,
    last_http_status,
    last_error_code
  )
  VALUES (
    p_idempotency_key,
    p_company_id,
    p_invoice_id,
    p_notification_type,
    p_alert_tier,
    p_as_of_date,
    p_initial_status,
    0,
    GREATEST(1, LEAST(10, COALESCE(p_max_attempts, 5))),
    COALESCE(p_next_attempt_at, now()),
    p_failure_category,
    p_http_status,
    LEFT(p_error_code, 64)
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT q.id INTO v_id
    FROM public.notification_retry_queue q
    WHERE q.idempotency_key = p_idempotency_key;
  END IF;

  RETURN v_id;
END;
$$;

-- 2. Atomic batch claiming with FOR UPDATE SKIP LOCKED + expired lease recovery
CREATE OR REPLACE FUNCTION public.claim_notification_retry_batch(
  p_batch_size integer DEFAULT 10,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
  id uuid,
  idempotency_key text,
  company_id uuid,
  invoice_id uuid,
  notification_type text,
  alert_tier text,
  as_of_date date,
  attempt_count integer,
  max_attempts integer,
  worker_claim_token uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(25, COALESCE(p_batch_size, 10)));
  v_lease_interval interval := make_interval(secs => GREATEST(30, LEAST(600, COALESCE(p_lease_seconds, 120))));
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT q.id
    FROM public.notification_retry_queue q
    WHERE (
      (q.status = 'pending' AND q.next_attempt_at <= now())
      OR (q.status = 'processing' AND q.lease_expires_at IS NOT NULL AND q.lease_expires_at <= now())
    )
    AND q.attempt_count < q.max_attempts
    ORDER BY q.next_attempt_at ASC, q.created_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_retry_queue q
  SET
    status = 'processing',
    attempt_count = q.attempt_count + 1,
    worker_claim_token = gen_random_uuid(),
    lease_expires_at = now() + v_lease_interval,
    updated_at = now()
  FROM candidates c
  WHERE q.id = c.id
  RETURNING
    q.id,
    q.idempotency_key,
    q.company_id,
    q.invoice_id,
    q.notification_type,
    q.alert_tier,
    q.as_of_date,
    q.attempt_count,
    q.max_attempts,
    q.worker_claim_token;
END;
$$;

-- 3. Token-guarded delivery finalization
CREATE OR REPLACE FUNCTION public.finalize_notification_retry_delivered(
  p_id uuid,
  p_claim_token uuid,
  p_message_id text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated uuid;
BEGIN
  UPDATE public.notification_retry_queue
  SET
    status = 'delivered',
    provider_message_id = COALESCE(NULLIF(btrim(p_message_id), ''), provider_message_id),
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = now()
  WHERE id = p_id
    AND status = 'processing'
    AND worker_claim_token = p_claim_token
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'lost_ownership';
  END IF;
  RETURN 'updated';
END;
$$;

-- 4. Token-guarded failure / dead-letter / delivery_unknown transition
CREATE OR REPLACE FUNCTION public.finalize_notification_retry_failure(
  p_id uuid,
  p_claim_token uuid,
  p_next_status text,
  p_next_attempt_at timestamptz,
  p_failure_category text,
  p_http_status integer DEFAULT NULL,
  p_error_code text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated uuid;
BEGIN
  IF p_next_status NOT IN ('pending', 'dead_letter', 'delivery_unknown') THEN
    RAISE EXCEPTION 'Invalid failure transition status: %', p_next_status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.notification_retry_queue
  SET
    status = p_next_status,
    next_attempt_at = CASE WHEN p_next_status = 'pending' THEN COALESCE(p_next_attempt_at, now() + interval '60 seconds') ELSE next_attempt_at END,
    last_failure_category = LEFT(p_failure_category, 64),
    last_http_status = p_http_status,
    last_error_code = LEFT(p_error_code, 64),
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = now()
  WHERE id = p_id
    AND status = 'processing'
    AND worker_claim_token = p_claim_token
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'lost_ownership';
  END IF;
  RETURN 'updated';
END;
$$;

-- 5. Operator reconciliation path for quarantined delivery_unknown jobs
CREATE OR REPLACE FUNCTION public.reconcile_notification_delivery_unknown(
  p_id uuid,
  p_resolution text,
  p_note text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_note text := btrim(COALESCE(p_note, ''));
  v_updated uuid;
BEGIN
  IF p_resolution NOT IN ('delivered', 'retry', 'dead_letter') THEN
    RAISE EXCEPTION 'Invalid reconciliation resolution: %', p_resolution
      USING ERRCODE = '22023';
  END IF;

  IF char_length(v_clean_note) < 8 THEN
    RAISE EXCEPTION 'Operator reconciliation note must be at least 8 characters.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.notification_retry_queue
  SET
    status = CASE WHEN p_resolution = 'retry' THEN 'pending' ELSE p_resolution END,
    next_attempt_at = CASE WHEN p_resolution = 'retry' THEN now() ELSE next_attempt_at END,
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    operator_reconciled_at = now(),
    operator_reconciled_note = LEFT(v_clean_note, 500),
    updated_at = now()
  WHERE id = p_id
    AND status = 'delivery_unknown'
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'not_found';
  END IF;
  RETURN 'reconciled';
END;
$$;

-- 6. Safe observability metrics (zero PII, emails, or financial figures)
CREATE OR REPLACE FUNCTION public.get_notification_queue_metrics(
  p_company_id uuid DEFAULT NULL
)
RETURNS TABLE (
  queued_count bigint,
  retry_count bigint,
  delivered_count bigint,
  dead_letter_count bigint,
  delivery_unknown_count bigint,
  latest_failure_category text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    count(*) FILTER (WHERE q.status IN ('pending', 'processing'))::bigint AS queued_count,
    COALESCE(sum(GREATEST(0, q.attempt_count - 1)), 0)::bigint AS retry_count,
    count(*) FILTER (WHERE q.status = 'delivered')::bigint AS delivered_count,
    count(*) FILTER (WHERE q.status = 'dead_letter')::bigint AS dead_letter_count,
    count(*) FILTER (WHERE q.status = 'delivery_unknown')::bigint AS delivery_unknown_count,
    (
      SELECT q2.last_failure_category
      FROM public.notification_retry_queue q2
      WHERE (p_company_id IS NULL OR q2.company_id = p_company_id)
        AND q2.last_failure_category IS NOT NULL
      ORDER BY q2.updated_at DESC
      LIMIT 1
    ) AS latest_failure_category
  FROM public.notification_retry_queue q
  WHERE p_company_id IS NULL OR q.company_id = p_company_id;
$$;

-- Strictly server-only execution grants
REVOKE ALL ON FUNCTION public.enqueue_notification_retry(text, uuid, uuid, text, text, date, text, timestamptz, text, integer, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_notification_retry_batch(integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_delivered(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_failure(uuid, uuid, text, timestamptz, text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_notification_delivery_unknown(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_notification_queue_metrics(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.enqueue_notification_retry(text, uuid, uuid, text, text, date, text, timestamptz, text, integer, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_notification_retry_batch(integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_delivered(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_failure(uuid, uuid, text, timestamptz, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_notification_delivery_unknown(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_notification_queue_metrics(uuid) TO service_role;

COMMIT;
