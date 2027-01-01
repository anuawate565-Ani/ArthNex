-- ArthNex Final Hardening — M-01: Discrepancy Status Write Guard
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-008.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.
--
-- Goal: Prevent direct PostgREST/SQL updates to invoice_discrepancies.status
-- (or resolved_at) from bypassing mandatory reason & atomic audit trail checks,
-- and prevent forging discrepancy audit events directly.

BEGIN;

-- 1. Restrict column-level UPDATE privileges on public.invoice_discrepancies
-- Ordinary description/metadata updates remain allowed for authenticated users,
-- while status and resolved_at cannot be modified directly.
REVOKE UPDATE, DELETE ON public.invoice_discrepancies FROM PUBLIC, anon, authenticated;
GRANT UPDATE (title, explanation, expected_value, actual_value)
  ON public.invoice_discrepancies TO authenticated;

-- 2. BEFORE UPDATE trigger enforcing status/resolved_at transitions go solely
-- through the trusted SECURITY DEFINER RPC (not user-settable GUCs alone).
CREATE OR REPLACE FUNCTION public.guard_discrepancy_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at THEN
    -- Direct calls from PostgREST / client roles run as authenticated, anon, or
    -- service_role. Only the owner-executed SECURITY DEFINER RPC runs as the
    -- function owner outside those client roles.
    IF current_user IN ('authenticated', 'anon', 'service_role') THEN
      RAISE EXCEPTION
        'Direct updates to discrepancy status or resolved_at are forbidden. Use resolve_invoice_discrepancy_atomic() with a reason of at least 8 characters.'
        USING ERRCODE = '42501';
    END IF;

    -- Enforce permitted status transitions
    IF NEW.status = OLD.status THEN
      RAISE EXCEPTION
        'Discrepancy is already in status %.', OLD.status
        USING ERRCODE = 'P0001';
    END IF;

    IF NOT (
      (OLD.status = 'open' AND NEW.status IN ('acknowledged', 'resolved', 'dismissed'))
      OR (OLD.status = 'acknowledged' AND NEW.status IN ('open', 'resolved', 'dismissed'))
      OR (OLD.status = 'resolved' AND NEW.status = 'open')
      OR (OLD.status = 'dismissed' AND NEW.status = 'open')
    ) THEN
      RAISE EXCEPTION
        'Invalid discrepancy status transition from % to %.', OLD.status, NEW.status
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_discrepancy_status_transition ON public.invoice_discrepancies;

CREATE TRIGGER trg_guard_discrepancy_status_transition
BEFORE UPDATE ON public.invoice_discrepancies
FOR EACH ROW
EXECUTE FUNCTION public.guard_discrepancy_status_transition();

REVOKE ALL ON FUNCTION public.guard_discrepancy_status_transition() FROM PUBLIC, anon, authenticated;

-- 3. Prevent forging discrepancy status audit events via direct INSERT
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

DROP TRIGGER IF EXISTS trg_guard_discrepancy_audit_events ON public.invoice_audit_events;

CREATE TRIGGER trg_guard_discrepancy_audit_events
BEFORE INSERT ON public.invoice_audit_events
FOR EACH ROW
EXECUTE FUNCTION public.guard_discrepancy_audit_events();

REVOKE ALL ON FUNCTION public.guard_discrepancy_audit_events() FROM PUBLIC, anon, authenticated;

-- 4. Upgrade resolve_invoice_discrepancy_atomic() to SECURITY DEFINER with
-- strict auth.uid(), company ownership, transition, reason, and audit checks.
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
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_uid uuid := auth.uid();
  v_prev_status text;
  v_title text;
  v_clean_reason text := btrim(COALESCE(p_reason, ''));
  v_updated_id uuid;
BEGIN
  -- 1. Require authenticated caller identity
  IF v_caller_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to update discrepancy status.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validate requested status
  IF p_status NOT IN ('open', 'acknowledged', 'resolved', 'dismissed') THEN
    RAISE EXCEPTION 'Invalid discrepancy status: %', p_status
      USING ERRCODE = '22023';
  END IF;

  -- 3. Require meaningful reason >= 8 characters for every atomic status change
  IF char_length(v_clean_reason) < 8 THEN
    RAISE EXCEPTION
      'A meaningful resolution, dismissal, or status-change reason (at least 8 characters) is required.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 4. Verify caller owns the target company (exact 002_rls_security.sql model).
  -- Return P0002 to avoid leaking foreign tenant existence.
  PERFORM 1
  FROM public.companies c
  WHERE c.id = p_company_id
    AND c.owner_id IS NOT NULL
    AND c.owner_id = v_caller_uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Discrepancy record not found or unauthorized.'
      USING ERRCODE = 'P0002';
  END IF;

  -- 5. Lock discrepancy row scoped strictly to (company_id, invoice_id, id)
  SELECT d.status, d.title
  INTO v_prev_status, v_title
  FROM public.invoice_discrepancies d
  JOIN public.invoices i
    ON i.id = d.invoice_id
   AND i.company_id = d.company_id
  WHERE d.id = p_discrepancy_id
    AND d.company_id = p_company_id
    AND d.invoice_id = p_invoice_id
  FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Discrepancy record not found or unauthorized.'
      USING ERRCODE = 'P0002';
  END IF;

  -- 6. Validate state transition
  IF v_prev_status = p_status THEN
    RAISE EXCEPTION 'Discrepancy is already in status %.', v_prev_status
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT (
    (v_prev_status = 'open' AND p_status IN ('acknowledged', 'resolved', 'dismissed'))
    OR (v_prev_status = 'acknowledged' AND p_status IN ('open', 'resolved', 'dismissed'))
    OR (v_prev_status = 'resolved' AND p_status = 'open')
    OR (v_prev_status = 'dismissed' AND p_status = 'open')
  ) THEN
    RAISE EXCEPTION
      'Invalid discrepancy status transition from % to %.', v_prev_status, p_status
      USING ERRCODE = '22023';
  END IF;

  -- 7. Validate optional evidence ownership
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

  -- 8. Update discrepancy status atomically
  UPDATE public.invoice_discrepancies
  SET
    status = p_status,
    resolved_at = CASE WHEN p_status IN ('resolved', 'dismissed') THEN now() ELSE NULL END
  WHERE id = p_discrepancy_id
    AND company_id = p_company_id
    AND invoice_id = p_invoice_id
  RETURNING id INTO v_updated_id;

  -- 9. Write immutable audit event atomically in the same transaction
  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    p_invoice_id,
    'discrepancy_' || p_status,
    'user',
    'Discrepancy "' || COALESCE(v_title, p_discrepancy_id::text) || '" marked ' || p_status
      || ': ' || v_clean_reason,
    jsonb_build_object(
      'discrepancyId', p_discrepancy_id,
      'previousStatus', v_prev_status,
      'newStatus', p_status,
      'reason', v_clean_reason,
      'evidenceId', p_evidence_id,
      'actorUserId', v_caller_uid
    )
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid) TO authenticated;

-- 5. Upgrade link_invoice_to_po_atomic() to SECURITY DEFINER with strict
-- auth.uid() & company ownership verification so legitimate PO link/re-link/unlink
-- operations can resolve obsolete po_mismatch rows without exposing direct
-- status UPDATE privileges on invoice_discrepancies to client roles.
CREATE OR REPLACE FUNCTION public.link_invoice_to_po_atomic(
  p_company_id uuid,
  p_invoice_id uuid,
  p_po_id uuid,
  p_po_number text,
  p_po_match_status text,
  p_discrepancies jsonb DEFAULT '[]'::jsonb,
  p_score numeric DEFAULT 0
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_uid uuid := auth.uid();
  v_updated_id uuid;
  v_prev_po_id uuid;
  v_inv_vendor_id uuid;
  v_po_vendor_id uuid;
  v_item jsonb;
  v_title text;
  v_expected text;
  v_actual text;
  v_same_po_rel boolean;
  v_clean_po_number text;
  v_event_type text;
  v_event_summary text;
BEGIN
  IF v_caller_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to link invoice to purchase order.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.companies c
  WHERE c.id = p_company_id
    AND c.owner_id IS NOT NULL
    AND c.owner_id = v_caller_uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target invoice not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  -- Lock target invoice row first (consistent lock order: invoices -> purchase_orders)
  SELECT po_id, vendor_id
  INTO v_prev_po_id, v_inv_vendor_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target invoice not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF p_po_id IS NOT NULL THEN
    SELECT vendor_id
    INTO v_po_vendor_id
    FROM public.purchase_orders
    WHERE id = p_po_id
      AND company_id = p_company_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM v_inv_vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_same_po_rel := (v_prev_po_id IS NOT NULL AND v_prev_po_id = p_po_id);
  v_clean_po_number := NULLIF(btrim(COALESCE(p_po_number, '')), '');

  IF p_po_id IS NOT NULL THEN
    v_event_type := 'po_linked';
    v_event_summary :=
      'Linked to '
      || COALESCE(v_clean_po_number, p_po_id::text)
      || ' ('
      || COALESCE(NULLIF(btrim(COALESCE(p_po_match_status, '')), ''), 'unmatched')
      || ')';
  ELSIF v_clean_po_number IS NULL THEN
    v_event_type := 'po_unlinked';
    v_event_summary := 'Unlinked from purchase order';
  ELSE
    v_event_type := 'po_reference_unmatched';
    v_event_summary :=
      'PO reference '
      || v_clean_po_number
      || ' unmatched ('
      || COALESCE(NULLIF(btrim(COALESCE(p_po_match_status, '')), ''), 'unmatched')
      || ')';
  END IF;

  UPDATE public.invoices
  SET
    po_id = p_po_id,
    po_number = p_po_number,
    po_match_status = p_po_match_status
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  RETURNING id INTO v_updated_id;

  -- Resolve obsolete active po_mismatch discrepancies (preserving historical records)
  UPDATE public.invoice_discrepancies d
  SET
    status = 'resolved',
    resolved_at = now()
  WHERE d.company_id = p_company_id
    AND d.invoice_id = v_updated_id
    AND d.category = 'po_mismatch'
    AND d.status IN ('open', 'acknowledged')
    AND (
      NOT v_same_po_rel
      OR NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_discrepancies, '[]'::jsonb)) AS elem
        WHERE elem->>'title' = d.title
          AND COALESCE(NULLIF(elem->>'expected_value', ''), '') = COALESCE(d.expected_value, '')
          AND COALESCE(NULLIF(elem->>'actual_value', ''), '') = COALESCE(d.actual_value, '')
      )
    );

  IF p_discrepancies IS NOT NULL AND jsonb_typeof(p_discrepancies) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_discrepancies)
    LOOP
      v_title := v_item->>'title';
      v_expected := NULLIF(v_item->>'expected_value', '');
      v_actual := NULLIF(v_item->>'actual_value', '');

      IF EXISTS (
        SELECT 1
        FROM public.invoice_discrepancies d
        WHERE d.company_id = p_company_id
          AND d.invoice_id = v_updated_id
          AND d.category = COALESCE(v_item->>'category', 'po_mismatch')
          AND d.title = v_title
          AND COALESCE(d.expected_value, '') = COALESCE(v_expected, '')
          AND COALESCE(d.actual_value, '') = COALESCE(v_actual, '')
          AND (
            d.status IN ('open', 'acknowledged')
            OR (v_same_po_rel AND d.status IN ('resolved', 'dismissed'))
          )
      ) THEN
        CONTINUE;
      END IF;

      INSERT INTO public.invoice_discrepancies (
        company_id, invoice_id, category, severity, title,
        explanation, expected_value, actual_value, status
      )
      VALUES (
        p_company_id,
        v_updated_id,
        v_item->>'category',
        v_item->>'severity',
        v_title,
        v_item->>'explanation',
        v_expected,
        v_actual,
        'open'
      );
    END LOOP;
  END IF;

  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    v_updated_id,
    v_event_type,
    'user',
    v_event_summary,
    jsonb_build_object('poId', p_po_id, 'poNumber', p_po_number, 'score', p_score)
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) TO authenticated;

COMMIT;
