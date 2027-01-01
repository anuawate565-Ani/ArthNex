-- ArthNex Targeted Remediation Round — Migration 014
-- Resolves:
--   A2: Revoke legacy unscoped notification RPCs from service_role.
--   A3: Enforce tenant (company_id) and invoice_id check on reserve_notification_delivery conflicts.
--   A4: Preserve provider_message_id on scoped failure/delivery_unknown transitions.
--   B1: Fix api_rate_limits reaper race (SKIP LOCKED + recheck expires_at) & serialize cap check.
--   J:  Add tenant-scoped reconcile_notification_delivery_unknown_scoped and revoke unscoped variant.
--
-- Forward-only, transactional, idempotent migration. Does NOT modify migrations 001-008.
-- NOT APPLIED to persistent local Supabase or hosted Supabase.

BEGIN;

-- =========================================================================
-- A2: Revoke legacy unscoped notification RPCs from service_role
-- =========================================================================
REVOKE ALL ON FUNCTION public.enqueue_notification_retry(
  text, uuid, uuid, text, text, date, text, timestamptz, text, integer, text, integer
) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.finalize_notification_retry_delivered(
  uuid, uuid, text
) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.finalize_notification_retry_failure(
  uuid, uuid, text, timestamptz, text, integer, text
) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.reconcile_notification_delivery_unknown(
  uuid, text, text
) FROM PUBLIC, anon, authenticated, service_role;

-- =========================================================================
-- A3: Tenant- and invoice-verified reserve_notification_delivery
-- =========================================================================
CREATE OR REPLACE FUNCTION public.reserve_notification_delivery(
  p_idempotency_key text,
  p_company_id uuid,
  p_invoice_id uuid,
  p_notification_type text,
  p_alert_tier text,
  p_as_of_date date,
  p_max_attempts integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
  outcome text,
  id uuid,
  attempt_count integer,
  max_attempts integer,
  worker_claim_token uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := now();
  v_lease interval := make_interval(secs => GREATEST(30, LEAST(600, COALESCE(p_lease_seconds, 120))));
  v_max integer := GREATEST(1, LEAST(10, COALESCE(p_max_attempts, 5)));
  v_row public.notification_retry_queue%ROWTYPE;
  v_new_token uuid := gen_random_uuid();
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'Idempotency key is required.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.notification_retry_queue (
    idempotency_key, company_id, invoice_id, notification_type, alert_tier,
    as_of_date, status, attempt_count, max_attempts, next_attempt_at,
    lease_expires_at, worker_claim_token, updated_at
  )
  VALUES (
    p_idempotency_key, p_company_id, p_invoice_id, p_notification_type, p_alert_tier,
    p_as_of_date, 'processing', 1, v_max, v_now,
    v_now + v_lease, v_new_token, v_now
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
    RETURN;
  END IF;

  -- Lock existing reservation row and strictly verify tenant + invoice ownership (A3)
  SELECT * INTO v_row
  FROM public.notification_retry_queue q
  WHERE q.idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF v_row.company_id IS DISTINCT FROM p_company_id
     OR v_row.invoice_id IS DISTINCT FROM p_invoice_id THEN
    RAISE EXCEPTION
      'Idempotency key collision across tenant or invoice rejected.'
      USING ERRCODE = '42501';
  END IF;

  IF v_row.status IN ('delivered', 'delivery_unknown', 'dead_letter', 'cancelled') THEN
    RETURN QUERY SELECT v_row.status, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.status = 'pending' THEN
    IF v_row.next_attempt_at > v_now THEN
      RETURN QUERY SELECT 'pending_backoff'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
      RETURN;
    END IF;
    IF v_row.attempt_count >= v_row.max_attempts THEN
      UPDATE public.notification_retry_queue
      SET status = 'dead_letter', last_failure_category = COALESCE(last_failure_category, 'max_attempts_exhausted'), updated_at = v_now
      WHERE notification_retry_queue.id = v_row.id;
      RETURN QUERY SELECT 'dead_letter'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
      RETURN;
    END IF;
    UPDATE public.notification_retry_queue
    SET
      status = 'processing',
      attempt_count = notification_retry_queue.attempt_count + 1,
      worker_claim_token = v_new_token,
      lease_expires_at = v_now + v_lease,
      external_request_started_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id
    RETURNING * INTO v_row;
    RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
    RETURN;
  END IF;

  -- status = 'processing'
  IF v_row.lease_expires_at IS NOT NULL AND v_row.lease_expires_at > v_now THEN
    RETURN QUERY SELECT 'processing'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.external_request_started_at IS NOT NULL THEN
    UPDATE public.notification_retry_queue
    SET
      status = 'delivery_unknown',
      last_failure_category = 'lease_expired_after_request_started',
      worker_claim_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id;
    RETURN QUERY SELECT 'delivery_unknown'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.attempt_count >= v_row.max_attempts THEN
    UPDATE public.notification_retry_queue
    SET
      status = 'dead_letter',
      last_failure_category = 'lease_expired_max_attempts',
      worker_claim_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id;
    RETURN QUERY SELECT 'dead_letter'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.notification_retry_queue
  SET
    status = 'processing',
    attempt_count = notification_retry_queue.attempt_count + 1,
    worker_claim_token = v_new_token,
    lease_expires_at = v_now + v_lease,
    updated_at = v_now
  WHERE notification_retry_queue.id = v_row.id
  RETURNING * INTO v_row;
  RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
END;
$$;

-- =========================================================================
-- A4: Preserve provider_message_id on scoped failure / delivery_unknown transitions
-- =========================================================================
DROP FUNCTION IF EXISTS public.finalize_notification_retry_failure_scoped(
  uuid, uuid, uuid, text, timestamptz, text, integer, text, text
);

DROP FUNCTION IF EXISTS public.finalize_notification_retry_failure_scoped(
  uuid, uuid, uuid, text, timestamptz, text, integer, text, text, text
);

CREATE FUNCTION public.finalize_notification_retry_failure_scoped(
  p_id uuid,
  p_company_id uuid,
  p_claim_token uuid,
  p_next_status text,
  p_next_attempt_at timestamptz,
  p_failure_category text,
  p_http_status integer DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_cancelled_reason text DEFAULT NULL,
  p_provider_message_id text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated uuid;
BEGIN
  IF p_next_status NOT IN ('pending', 'dead_letter', 'delivery_unknown', 'cancelled') THEN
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
    provider_message_id = COALESCE(NULLIF(btrim(p_provider_message_id), ''), provider_message_id),
    cancelled_reason = CASE WHEN p_next_status = 'cancelled' THEN LEFT(COALESCE(p_cancelled_reason, p_failure_category), 120) ELSE cancelled_reason END,
    external_request_started_at = CASE WHEN p_next_status IN ('pending', 'cancelled') THEN NULL ELSE external_request_started_at END,
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = now()
  WHERE id = p_id
    AND company_id = p_company_id
    AND status = 'processing'
    AND worker_claim_token = p_claim_token
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'lost_ownership';
  END IF;
  RETURN 'updated';
END;
$$;

-- =========================================================================
-- J: Tenant-scoped operator reconciliation
-- =========================================================================
CREATE OR REPLACE FUNCTION public.reconcile_notification_delivery_unknown_scoped(
  p_id uuid,
  p_company_id uuid,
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
    max_attempts = CASE
      WHEN p_resolution = 'retry' AND attempt_count >= max_attempts
        THEN LEAST(10, attempt_count + 1)
      ELSE max_attempts
    END,
    external_request_started_at = CASE WHEN p_resolution = 'retry' THEN NULL ELSE external_request_started_at END,
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    operator_reconciled_at = now(),
    operator_reconciled_note = LEFT(v_clean_note, 500),
    updated_at = now()
  WHERE id = p_id
    AND company_id = p_company_id
    AND status = 'delivery_unknown'
    AND (p_resolution <> 'retry' OR attempt_count < 10)
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'not_found';
  END IF;
  RETURN 'reconciled';
END;
$$;

-- =========================================================================
-- B1: Concurrency-safe distributed rate-limit reaper & serialized cap check
-- =========================================================================
CREATE OR REPLACE FUNCTION public.check_distributed_rate_limit(
  p_bucket_key text,
  p_max_requests integer,
  p_window_ms integer
)
RETURNS TABLE (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_key text := LEFT(btrim(COALESCE(p_bucket_key, '')), 128);
  v_now timestamptz := now();
  v_window_interval interval := make_interval(secs => GREATEST(1, LEAST(3600, p_window_ms / 1000.0)));
  v_existing_count integer;
  v_existing_expires timestamptz;
  v_active_rows integer;
  v_max_bucket_rows CONSTANT integer := 50000;
BEGIN
  IF char_length(v_clean_key) = 0 OR p_max_requests IS NULL OR p_max_requests < 1 OR p_window_ms IS NULL OR p_window_ms < 1000 THEN
    RAISE EXCEPTION 'Invalid rate-limit parameters.' USING ERRCODE = '22023';
  END IF;

  -- Concurrency-safe opportunistic reaping: lock expired rows with SKIP LOCKED
  -- AND re-verify expires_at <= v_now inside DELETE so a concurrently refreshed
  -- bucket can NEVER be deleted by a stale reaper (B1).
  WITH expired AS (
    SELECT rl.bucket_key
    FROM public.api_rate_limits rl
    WHERE rl.expires_at <= v_now
      AND rl.bucket_key <> v_clean_key
    ORDER BY rl.expires_at ASC
    LIMIT 200
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.api_rate_limits d
  USING expired e
  WHERE d.bucket_key = e.bucket_key
    AND d.expires_at <= v_now;

  -- Lock existing bucket if present
  SELECT rl.hit_count, rl.expires_at
  INTO v_existing_count, v_existing_expires
  FROM public.api_rate_limits rl
  WHERE rl.bucket_key = v_clean_key
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Serialize ONLY new-key insertions against the 50,000-row storage cap
    PERFORM pg_advisory_xact_lock(hashtext('arthnex_api_rate_limits_cap_check'));

    -- Re-check after lock in case another transaction just inserted this key
    SELECT rl.hit_count, rl.expires_at
    INTO v_existing_count, v_existing_expires
    FROM public.api_rate_limits rl
    WHERE rl.bucket_key = v_clean_key
    FOR UPDATE;

    IF NOT FOUND THEN
      SELECT count(*)::integer INTO v_active_rows FROM public.api_rate_limits;
      IF v_active_rows >= v_max_bucket_rows THEN
        RETURN QUERY SELECT false, 0, 60;
        RETURN;
      END IF;

      INSERT INTO public.api_rate_limits (
        bucket_key, window_start, window_ms, hit_count, expires_at, updated_at
      )
      VALUES (
        v_clean_key, v_now, LEAST(3600000, p_window_ms), 1, v_now + v_window_interval, v_now
      )
      RETURNING hit_count, expires_at INTO v_existing_count, v_existing_expires;

      RETURN QUERY SELECT true, GREATEST(0, p_max_requests - v_existing_count), 0;
      RETURN;
    END IF;
  END IF;

  IF v_existing_expires <= v_now THEN
    UPDATE public.api_rate_limits
    SET
      window_start = v_now,
      window_ms = LEAST(3600000, p_window_ms),
      hit_count = 1,
      expires_at = v_now + v_window_interval,
      updated_at = v_now
    WHERE bucket_key = v_clean_key;

    RETURN QUERY SELECT true, GREATEST(0, p_max_requests - 1), 0;
    RETURN;
  END IF;

  IF v_existing_count >= p_max_requests THEN
    RETURN QUERY SELECT
      false,
      0,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_existing_expires - v_now)))::integer);
    RETURN;
  END IF;

  UPDATE public.api_rate_limits
  SET
    hit_count = hit_count + 1,
    updated_at = v_now
  WHERE bucket_key = v_clean_key
  RETURNING hit_count INTO v_existing_count;

  RETURN QUERY SELECT true, GREATEST(0, p_max_requests - v_existing_count), 0;
END;
$$;

-- Least-privilege ACLs for all updated/new RPCs
REVOKE ALL ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_notification_delivery_unknown_scoped(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_notification_delivery_unknown_scoped(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) TO service_role;

COMMIT;
