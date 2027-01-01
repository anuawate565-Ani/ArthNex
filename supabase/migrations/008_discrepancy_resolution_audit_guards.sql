-- ArthNex Phase 3: Discrepancy Resolution Audit & History Guards (BUG-19)
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-007.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.

BEGIN;

-- 1. Guard discrepancy ownership immutability & prevent direct DELETE of history
CREATE OR REPLACE FUNCTION public.guard_discrepancy_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_parent_exists boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Allow ON DELETE CASCADE when parent invoice row has already been removed
    -- (e.g., reset_judge_sandbox()). Block direct deletion of discrepancy history.
    SELECT EXISTS (
      SELECT 1
      FROM public.invoices i
      WHERE i.id = OLD.invoice_id
        AND i.company_id = OLD.company_id
    ) INTO v_parent_exists;

    IF v_parent_exists THEN
      RAISE EXCEPTION
        'Discrepancy history records cannot be deleted; use resolve or dismiss with an audit reason.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN OLD;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION
      'Discrepancy company_id is immutable and cannot be transferred across tenants.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    RAISE EXCEPTION
      'Discrepancy invoice_id is immutable and cannot be reassigned.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_discrepancy_integrity ON public.invoice_discrepancies;

CREATE TRIGGER trg_guard_discrepancy_integrity
BEFORE UPDATE OR DELETE ON public.invoice_discrepancies
FOR EACH ROW
EXECUTE FUNCTION public.guard_discrepancy_integrity();

REVOKE ALL ON FUNCTION public.guard_discrepancy_integrity() FROM PUBLIC, anon, authenticated;

-- 2. Atomic Discrepancy Resolution / Dismissal RPC with Required Reason & Audit Trail
CREATE OR REPLACE FUNCTION public.resolve_invoice_discrepancy_atomic(
  p_company_id uuid,
  p_invoice_id uuid,
  p_discrepancy_id uuid,
  p_status text,
  p_reason text,
  p_evidence_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_prev_status text;
  v_title text;
  v_clean_reason text := btrim(COALESCE(p_reason, ''));
  v_updated_id uuid;
BEGIN
  IF p_status NOT IN ('open', 'acknowledged', 'resolved', 'dismissed') THEN
    RAISE EXCEPTION 'Invalid discrepancy status: %', p_status
      USING ERRCODE = '22023';
  END IF;

  IF p_status IN ('resolved', 'dismissed') AND char_length(v_clean_reason) < 8 THEN
    RAISE EXCEPTION
      'A meaningful resolution or dismissal reason (at least 8 characters) is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_evidence_id IS NOT NULL THEN
    PERFORM 1
    FROM public.invoice_evidence e
    WHERE e.id = p_evidence_id
      AND e.company_id = p_company_id
      AND e.invoice_id = p_invoice_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced evidence record not found for this invoice.'
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  SELECT d.status, d.title
  INTO v_prev_status, v_title
  FROM public.invoice_discrepancies d
  WHERE d.id = p_discrepancy_id
    AND d.company_id = p_company_id
    AND d.invoice_id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Discrepancy record not found or unauthorized.'
      USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.invoice_discrepancies
  SET
    status = p_status,
    resolved_at = CASE WHEN p_status IN ('resolved', 'dismissed') THEN now() ELSE NULL END
  WHERE id = p_discrepancy_id
    AND company_id = p_company_id
    AND invoice_id = p_invoice_id
  RETURNING id INTO v_updated_id;

  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    p_invoice_id,
    'discrepancy_' || p_status,
    'user',
    'Discrepancy "' || COALESCE(v_title, p_discrepancy_id::text) || '" marked ' || p_status
      || CASE WHEN char_length(v_clean_reason) > 0 THEN ': ' || v_clean_reason ELSE '' END,
    jsonb_build_object(
      'discrepancyId', p_discrepancy_id,
      'previousStatus', v_prev_status,
      'newStatus', p_status,
      'reason', NULLIF(v_clean_reason, ''),
      'evidenceId', p_evidence_id
    )
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid) TO authenticated;

COMMIT;
