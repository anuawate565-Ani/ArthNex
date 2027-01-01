-- ArthNex Final Critical Remediation — Unified Notification Lifecycle & Security Guards
-- Resolves: C-1, H-1, H-2, M-3, M-4, Low #1, Low #2, Low #3, Low #4, Low #5, Low #7.
-- Forward-only, transactional, idempotent migration. Does NOT modify migrations 001-010.

BEGIN;

-- =========================================================================
-- 1. Notification Retry Queue Lifecycle Hardening (C-1 / H-1 / H-2 / M-3 / M-4)
-- =========================================================================
ALTER TABLE public.notification_retry_queue
  ADD COLUMN IF NOT EXISTS external_request_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_reason text;

ALTER TABLE public.notification_retry_queue
  DROP CONSTRAINT IF EXISTS notification_retry_queue_status_check;

ALTER TABLE public.notification_retry_queue
  ADD CONSTRAINT notification_retry_queue_status_check
  CHECK (status IN ('pending', 'processing', 'delivered', 'dead_letter', 'delivery_unknown', 'cancelled'));

-- Single authoritative reservation entry point for BOTH initial /api/send-alerts
-- and retry coordination. Enforces unique idempotency_key at the DB layer and
-- prevents bypassing pending, processing, delivery_unknown, delivered, dead_letter,
-- or cancelled entries.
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
  -- Attempt atomic insert first as 'processing'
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

  -- Lock existing reservation row
  SELECT * INTO v_row
  FROM public.notification_retry_queue q
  WHERE q.idempotency_key = p_idempotency_key
  FOR UPDATE;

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

  -- Lease expired: NEVER blindly resend if external provider request was started!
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

  -- Safe recovery of pre-request-start expired lease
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

-- Durably record that an external Brevo HTTP call is about to start (H-1 / H-2)
CREATE OR REPLACE FUNCTION public.mark_notification_request_started(
  p_id uuid,
  p_company_id uuid,
  p_claim_token uuid,
  p_lease_seconds integer DEFAULT 120
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated uuid;
  v_lease interval := make_interval(secs => GREATEST(30, LEAST(600, COALESCE(p_lease_seconds, 120))));
BEGIN
  UPDATE public.notification_retry_queue
  SET
    external_request_started_at = now(),
    lease_expires_at = now() + v_lease,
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

-- Durably store provider_message_id immediately after Brevo HTTP 201 (H-1 / H-2)
CREATE OR REPLACE FUNCTION public.mark_notification_provider_accepted(
  p_id uuid,
  p_company_id uuid,
  p_claim_token uuid,
  p_message_id text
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
    provider_message_id = COALESCE(NULLIF(btrim(p_message_id), ''), provider_message_id),
    last_http_status = 201,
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

-- Upgrade claim_notification_retry_batch to reap expired leases safely (M-3):
-- - Expired processing rows with external_request_started_at -> delivery_unknown
-- - Expired processing rows at max_attempts without external start -> dead_letter
-- - Only then claim due pending or recoverable expired pre-request rows.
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
  v_now timestamptz := now();
  v_limit integer := GREATEST(1, LEAST(25, COALESCE(p_batch_size, 10)));
  v_lease_interval interval := make_interval(secs => GREATEST(30, LEAST(600, COALESCE(p_lease_seconds, 120))));
BEGIN
  -- 1. Quarantine crashed workers that had already started an external request (incl. final attempt!)
  UPDATE public.notification_retry_queue q
  SET
    status = 'delivery_unknown',
    last_failure_category = 'lease_expired_after_request_started',
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = v_now
  WHERE q.status = 'processing'
    AND q.lease_expires_at IS NOT NULL
    AND q.lease_expires_at <= v_now
    AND q.external_request_started_at IS NOT NULL;

  -- 2. Dead-letter crashed pre-request workers that exhausted max_attempts
  UPDATE public.notification_retry_queue q
  SET
    status = 'dead_letter',
    last_failure_category = 'lease_expired_max_attempts',
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = v_now
  WHERE q.status = 'processing'
    AND q.lease_expires_at IS NOT NULL
    AND q.lease_expires_at <= v_now
    AND q.external_request_started_at IS NULL
    AND q.attempt_count >= q.max_attempts;

  -- 3. Atomically claim due pending rows or recoverable expired pre-request rows
  RETURN QUERY
  WITH candidates AS (
    SELECT q.id
    FROM public.notification_retry_queue q
    WHERE (
      (q.status = 'pending' AND q.next_attempt_at <= v_now)
      OR (
        q.status = 'processing'
        AND q.lease_expires_at IS NOT NULL
        AND q.lease_expires_at <= v_now
        AND q.external_request_started_at IS NULL
      )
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
    lease_expires_at = v_now + v_lease_interval,
    external_request_started_at = NULL,
    updated_at = v_now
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

-- Upgrade finalize_notification_retry_delivered to support company scoping
CREATE OR REPLACE FUNCTION public.finalize_notification_retry_delivered_scoped(
  p_id uuid,
  p_company_id uuid,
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

-- Upgrade finalize_notification_retry_failure to support company scoping + 'cancelled'
CREATE OR REPLACE FUNCTION public.finalize_notification_retry_failure_scoped(
  p_id uuid,
  p_company_id uuid,
  p_claim_token uuid,
  p_next_status text,
  p_next_attempt_at timestamptz,
  p_failure_category text,
  p_http_status integer DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_cancelled_reason text DEFAULT NULL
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

-- Upgrade operator reconciliation: explicitly bump max_attempts when operator
-- authorizes retry at or above current max_attempts so it never stalls (M-3 / Low #4).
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
    AND status = 'delivery_unknown'
    AND (p_resolution <> 'retry' OR attempt_count < 10)
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'not_found';
  END IF;
  RETURN 'reconciled';
END;
$$;

-- Upgrade metrics RPC (M-4 / Low #5): excludes 'cancelled' from dead_letter_count,
-- includes permanent_failure_count (4xx dead letters) & cancelled_count.
DROP FUNCTION IF EXISTS public.get_notification_queue_metrics(uuid);

CREATE FUNCTION public.get_notification_queue_metrics(
  p_company_id uuid DEFAULT NULL
)
RETURNS TABLE (
  queued_count bigint,
  retry_count bigint,
  delivered_count bigint,
  dead_letter_count bigint,
  permanent_failure_count bigint,
  delivery_unknown_count bigint,
  cancelled_count bigint,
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
    count(*) FILTER (WHERE q.status = 'dead_letter' AND q.last_http_status BETWEEN 400 AND 499 AND q.last_http_status <> 429)::bigint AS permanent_failure_count,
    count(*) FILTER (WHERE q.status = 'delivery_unknown')::bigint AS delivery_unknown_count,
    count(*) FILTER (WHERE q.status = 'cancelled')::bigint AS cancelled_count,
    (
      SELECT q2.last_failure_category
      FROM public.notification_retry_queue q2
      WHERE (p_company_id IS NULL OR q2.company_id = p_company_id)
        AND q2.last_failure_category IS NOT NULL
        AND q2.status <> 'cancelled'
      ORDER BY q2.updated_at DESC
      LIMIT 1
    ) AS latest_failure_category
  FROM public.notification_retry_queue q
  WHERE p_company_id IS NULL OR q.company_id = p_company_id;
$$;

-- Cursor-paginated production company listing so Cron never truncates at 100 (M-4)
CREATE OR REPLACE FUNCTION public.list_production_companies_page(
  p_after_created_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL,
  p_page_size integer DEFAULT 50
)
RETURNS TABLE (
  id uuid,
  owner_id uuid,
  is_sandbox boolean,
  name text,
  tax_regime text,
  tax_slab_rate numeric,
  rbi_bank_rate_override numeric,
  created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    c.id, c.owner_id, c.is_sandbox, c.name, c.tax_regime,
    c.tax_slab_rate, c.rbi_bank_rate_override, c.created_at
  FROM public.companies c
  WHERE c.owner_id IS NOT NULL
    AND c.is_sandbox = false
    AND (
      p_after_created_at IS NULL
      OR p_after_id IS NULL
      OR (c.created_at, c.id) > (p_after_created_at, p_after_id)
    )
  ORDER BY c.created_at ASC, c.id ASC
  LIMIT GREATEST(1, LEAST(100, COALESCE(p_page_size, 50)));
$$;

-- =========================================================================
-- 2. Migration 009 Low #1 & #2: Block pre-resolved INSERT + case-normalize audit events
-- =========================================================================
CREATE OR REPLACE FUNCTION public.guard_discrepancy_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.status NOT IN ('open', 'acknowledged') OR NEW.resolved_at IS NOT NULL)
     AND current_user IN ('authenticated', 'anon', 'service_role') THEN
    RAISE EXCEPTION
      'Discrepancy rows cannot be inserted directly as resolved or dismissed. Create as open and transition via resolve_invoice_discrepancy_atomic().'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_discrepancy_insert ON public.invoice_discrepancies;

CREATE TRIGGER trg_guard_discrepancy_insert
BEFORE INSERT ON public.invoice_discrepancies
FOR EACH ROW
EXECUTE FUNCTION public.guard_discrepancy_insert();

REVOKE ALL ON FUNCTION public.guard_discrepancy_insert() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_discrepancy_audit_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_norm_type text := lower(btrim(COALESCE(NEW.event_type, '')));
BEGIN
  IF v_norm_type IN (
    'discrepancy_open',
    'discrepancy_acknowledged',
    'discrepancy_resolved',
    'discrepancy_dismissed',
    'discrepancy_updated'
  ) AND current_user IN ('authenticated', 'anon', 'service_role') THEN
    RAISE EXCEPTION
      'Discrepancy status audit events cannot be inserted directly; use resolve_invoice_discrepancy_atomic().'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_discrepancy_audit_events() FROM PUBLIC, anon, authenticated;

-- =========================================================================
-- 3. Low #3: Remove user-settable arthnex.in_dup_payment_recalc GUC bypass
-- =========================================================================
CREATE OR REPLACE FUNCTION public.guard_invoice_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_po_company_id uuid;
  v_po_vendor_id uuid;
  v_confirmed_paid numeric(14,2);
BEGIN
  IF NEW.duplicate_status = 'confirmed_duplicate' THEN
    IF NEW.status = 'Paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Paid') THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot be marked Paid.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.status = 'Disputed' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Disputed') THEN
      -- Trusted DB-only check (replaces user-settable custom GUC): only permit
      -- coercing trg_calculate_msme_statutory_deadline's Disputed flip back to
      -- Pending when running inside a nested payment-ledger trigger (depth >= 2)
      -- where paid_amount actually changed to match confirmed payments.
      IF TG_OP = 'UPDATE'
         AND pg_trigger_depth() >= 2
         AND NEW.paid_amount IS DISTINCT FROM OLD.paid_amount
         AND OLD.written_objection_date IS NOT NULL
         AND NEW.written_objection_date IS NOT DISTINCT FROM OLD.written_objection_date
         AND OLD.objection_resolution_date IS NULL
         AND NEW.objection_resolution_date IS NULL THEN
        SELECT COALESCE(SUM(CASE WHEN p.status = 'Confirmed' THEN p.amount ELSE 0 END), 0)
        INTO v_confirmed_paid
        FROM public.invoice_payments p
        WHERE p.invoice_id = NEW.id;

        IF NEW.paid_amount = v_confirmed_paid AND NEW.paid_amount < NEW.amount THEN
          NEW.status := 'Pending';
        ELSE
          RAISE EXCEPTION
            'Confirmed duplicate invoice cannot be transitioned to Disputed status.'
            USING ERRCODE = 'P0001';
        END IF;
      ELSE
        RAISE EXCEPTION
          'Confirmed duplicate invoice cannot be transitioned to Disputed status.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    IF (TG_OP = 'INSERT' AND NEW.written_objection_date IS NOT NULL)
       OR (
         TG_OP = 'UPDATE'
         AND NEW.written_objection_date IS DISTINCT FROM OLD.written_objection_date
         AND NEW.written_objection_date IS NOT NULL
       ) THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot receive new statutory defect objections.'
        USING ERRCODE = 'P0001';
    END IF;

    IF TG_OP = 'UPDATE'
       AND OLD.objection_resolution_date IS NOT NULL
       AND NEW.objection_resolution_date IS NULL THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice defect objection resolution cannot be cleared.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NEW.po_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.po_id IS DISTINCT FROM OLD.po_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id
     ) THEN
    SELECT po.company_id, po.vendor_id
    INTO v_po_company_id, v_po_vendor_id
    FROM public.purchase_orders po
    WHERE po.id = NEW.po_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced purchase order % not found or unauthorized.', NEW.po_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_po_company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'Cross-company PO link rejected: invoice company does not match purchase order company.'
        USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM NEW.vendor_id THEN
      RAISE EXCEPTION 'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_invoice_integrity() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.recalculate_invoice_payment_ledger(p_invoice_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_invoice_amount numeric(14,2);
  v_duplicate_status text;
  v_current_status text;
  v_total_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  IF p_invoice_id IS NULL THEN
    RETURN;
  END IF;

  SELECT amount, duplicate_status, status
  INTO v_invoice_amount, v_duplicate_status, v_current_status
  FROM public.invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF v_invoice_amount IS NULL THEN
    RETURN;
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'Confirmed' THEN amount ELSE 0 END), 0),
    MAX(CASE WHEN status = 'Confirmed' THEN payment_date ELSE NULL END)
  INTO v_total_paid, v_latest_paid_date
  FROM public.invoice_payments
  WHERE invoice_id = p_invoice_id;

  IF v_total_paid > v_invoice_amount THEN
    RAISE EXCEPTION
      'Payment overpayment rejected: confirmed payments (%) exceed invoice amount (%).',
      v_total_paid, v_invoice_amount
      USING ERRCODE = 'P0001';
  END IF;

  IF v_duplicate_status = 'confirmed_duplicate' THEN
    -- No user-settable GUC; guard_invoice_integrity verifies pg_trigger_depth() >= 2
    -- and exact confirmed payment sum directly from invoice_payments.
    UPDATE public.invoices
    SET
      paid_amount = v_total_paid,
      status = CASE
        WHEN v_total_paid >= v_invoice_amount AND v_current_status = 'Paid' THEN 'Paid'
        ELSE 'Pending'
      END,
      paid_date = CASE
        WHEN v_total_paid >= v_invoice_amount AND v_current_status = 'Paid'
          THEN COALESCE(v_latest_paid_date, paid_date)
        ELSE NULL
      END
    WHERE id = p_invoice_id;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.defect_objections d
    WHERE d.invoice_id = p_invoice_id
      AND d.resolved_date IS NULL
  ) INTO v_has_open_objection;

  UPDATE public.invoices
  SET
    paid_amount = v_total_paid,
    status = CASE
      WHEN v_total_paid >= v_invoice_amount THEN 'Paid'
      WHEN v_has_open_objection THEN 'Disputed'
      ELSE 'Pending'
    END,
    paid_date = CASE
      WHEN v_total_paid >= v_invoice_amount THEN COALESCE(v_latest_paid_date, paid_date)
      ELSE NULL
    END
  WHERE id = p_invoice_id;
END;
$$;

REVOKE ALL ON FUNCTION public.recalculate_invoice_payment_ledger(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recalculate_invoice_payment_ledger(uuid) TO authenticated;

-- =========================================================================
-- 4. Low #7: Preserve multi-objection history in handle_defect_objection()
-- =========================================================================
CREATE OR REPLACE FUNCTION public.handle_defect_objection()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_earliest_open_date date;
  v_latest_obj_date date;
  v_latest_res_date date;
BEGIN
  SELECT min(d.objection_date)
  INTO v_earliest_open_date
  FROM public.defect_objections d
  WHERE d.invoice_id = NEW.invoice_id
    AND d.company_id = NEW.company_id
    AND d.resolved_date IS NULL;

  IF v_earliest_open_date IS NOT NULL THEN
    -- Keep invoice Disputed anchored to earliest unresolved objection without losing history
    UPDATE public.invoices
    SET
      written_objection_date = v_earliest_open_date,
      objection_resolution_date = NULL,
      status = CASE WHEN status = 'Paid' THEN 'Paid' ELSE 'Disputed' END
    WHERE id = NEW.invoice_id
      AND company_id = NEW.company_id;
  ELSE
    SELECT d.objection_date, d.resolved_date
    INTO v_latest_obj_date, v_latest_res_date
    FROM public.defect_objections d
    WHERE d.invoice_id = NEW.invoice_id
      AND d.company_id = NEW.company_id
    ORDER BY d.resolved_date DESC NULLS LAST, d.objection_date DESC, d.created_at DESC
    LIMIT 1;

    UPDATE public.invoices
    SET
      written_objection_date = COALESCE(v_latest_obj_date, NEW.objection_date),
      objection_resolution_date = COALESCE(v_latest_res_date, NEW.resolved_date),
      status = CASE WHEN status = 'Paid' THEN 'Paid' ELSE 'Pending' END
    WHERE id = NEW.invoice_id
      AND company_id = NEW.company_id;
  END IF;

  RETURN NEW;
END;
$$;

-- Server-only grants for all new/updated notification queue RPCs
REVOKE ALL ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_notification_request_started(uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_notification_provider_accepted(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_delivered_scoped(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_notification_queue_metrics(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_production_companies_page(timestamptz, uuid, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_notification_request_started(uuid, uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_notification_provider_accepted(uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_delivered_scoped(uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_notification_queue_metrics(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_production_companies_page(timestamptz, uuid, integer) TO service_role;

COMMIT;
