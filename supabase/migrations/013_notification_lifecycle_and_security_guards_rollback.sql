-- Rollback for 013_notification_lifecycle_and_security_guards.sql
-- DATA-SAFE ROLLBACK (A5):
-- 1. Preflight checks abort BEFORE any destructive DDL if cancelled rows,
--    cancelled_reason values, or external_request_started_at metadata exist.
--    Never silently rewrites 'cancelled' to 'dead_letter' or discards history.
-- 2. Restores exact pre-013 definitions for ALL modified functions:
--    - claim_notification_retry_batch (010)
--    - reconcile_notification_delivery_unknown (010)
--    - get_notification_queue_metrics (010)
--    - guard_discrepancy_audit_events (009)
--    - guard_invoice_integrity (007)
--    - recalculate_invoice_payment_ledger (007)
--    - handle_defect_objection (001)

BEGIN;

DO $$
DECLARE
  v_cancelled_count bigint;
  v_started_count bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'notification_retry_queue'
      AND column_name = 'cancelled_reason'
  ) THEN
    SELECT count(*)
    INTO v_cancelled_count
    FROM public.notification_retry_queue
    WHERE status = 'cancelled' OR cancelled_reason IS NOT NULL;

    IF v_cancelled_count > 0 THEN
      RAISE EXCEPTION
        'Rollback 013 aborted: % notification_retry_queue row(s) have status=cancelled or cancelled_reason populated. Export/archive before rollback.',
        v_cancelled_count
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'notification_retry_queue'
      AND column_name = 'external_request_started_at'
  ) THEN
    SELECT count(*)
    INTO v_started_count
    FROM public.notification_retry_queue
    WHERE external_request_started_at IS NOT NULL;

    IF v_started_count > 0 THEN
      RAISE EXCEPTION
        'Rollback 013 aborted: % notification_retry_queue row(s) have external_request_started_at populated. Archive/reconcile before dropping metadata.',
        v_started_count
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.list_production_companies_page(timestamptz, uuid, integer);
DROP FUNCTION IF EXISTS public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text);
DROP FUNCTION IF EXISTS public.finalize_notification_retry_delivered_scoped(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.mark_notification_provider_accepted(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.mark_notification_request_started(uuid, uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer);

DROP TRIGGER IF EXISTS trg_guard_discrepancy_insert ON public.invoice_discrepancies;
DROP FUNCTION IF EXISTS public.guard_discrepancy_insert();

-- Restore exact migration 009 guard_discrepancy_audit_events()
CREATE OR REPLACE FUNCTION public.guard_discrepancy_audit_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.event_type IN (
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

-- Restore exact migration 007 guard_invoice_integrity()
CREATE OR REPLACE FUNCTION public.guard_invoice_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_po_company_id uuid;
  v_po_vendor_id uuid;
BEGIN
  IF NEW.duplicate_status = 'confirmed_duplicate' THEN
    IF NEW.status = 'Paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Paid') THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot be marked Paid.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.status = 'Disputed' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Disputed') THEN
      IF TG_OP = 'UPDATE'
         AND current_setting('arthnex.in_dup_payment_recalc', true) = 'true'
         AND OLD.written_objection_date IS NOT NULL
         AND NEW.written_objection_date IS NOT DISTINCT FROM OLD.written_objection_date
         AND OLD.objection_resolution_date IS NULL
         AND NEW.objection_resolution_date IS NULL THEN
        NEW.status := 'Pending';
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
      RAISE EXCEPTION
        'Referenced purchase order % not found or unauthorized.',
        NEW.po_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_po_company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION
        'Cross-company PO link rejected: invoice company does not match purchase order company.'
        USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM NEW.vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_invoice_integrity() FROM PUBLIC, anon, authenticated;

-- Restore exact migration 007 recalculate_invoice_payment_ledger()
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
    PERFORM set_config('arthnex.in_dup_payment_recalc', 'true', true);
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
    PERFORM set_config('arthnex.in_dup_payment_recalc', 'false', true);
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

-- Restore exact migration 001 handle_defect_objection()
CREATE OR REPLACE FUNCTION public.handle_defect_objection()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.resolved_date IS NULL THEN
    UPDATE public.invoices
    SET
      written_objection_date = NEW.objection_date,
      objection_resolution_date = NULL,
      status = CASE WHEN status = 'Paid' THEN 'Paid' ELSE 'Disputed' END
    WHERE id = NEW.invoice_id
      AND company_id = NEW.company_id;
  ELSE
    UPDATE public.invoices
    SET
      written_objection_date = NEW.objection_date,
      objection_resolution_date = NEW.resolved_date,
      status = CASE WHEN status = 'Paid' THEN 'Paid' ELSE 'Pending' END
    WHERE id = NEW.invoice_id
      AND company_id = NEW.company_id;
  END IF;

  RETURN NEW;
END;
$$;

-- Restore exact migration 010 claim_notification_retry_batch()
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
REVOKE ALL ON FUNCTION public.claim_notification_retry_batch(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_notification_retry_batch(integer, integer) TO service_role;

-- Restore exact migration 010 reconcile_notification_delivery_unknown()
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
REVOKE ALL ON FUNCTION public.reconcile_notification_delivery_unknown(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_notification_delivery_unknown(uuid, text, text) TO service_role;

DROP FUNCTION IF EXISTS public.get_notification_queue_metrics(uuid);
CREATE FUNCTION public.get_notification_queue_metrics(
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
REVOKE ALL ON FUNCTION public.get_notification_queue_metrics(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_notification_queue_metrics(uuid) TO service_role;

ALTER TABLE public.notification_retry_queue
  DROP CONSTRAINT IF EXISTS notification_retry_queue_status_check;

ALTER TABLE public.notification_retry_queue
  ADD CONSTRAINT notification_retry_queue_status_check
  CHECK (status IN ('pending', 'processing', 'delivered', 'dead_letter', 'delivery_unknown'));

ALTER TABLE public.notification_retry_queue
  DROP COLUMN IF EXISTS cancelled_reason,
  DROP COLUMN IF EXISTS external_request_started_at;

COMMIT;
