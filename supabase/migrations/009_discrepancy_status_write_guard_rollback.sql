-- Rollback for 009_discrepancy_status_write_guard.sql
-- Restores migration 008 state cleanly. Does NOT touch migrations 001-008.

BEGIN;

DROP TRIGGER IF EXISTS trg_guard_discrepancy_status_transition ON public.invoice_discrepancies;
DROP FUNCTION IF EXISTS public.guard_discrepancy_status_transition();

DROP TRIGGER IF EXISTS trg_guard_discrepancy_audit_events ON public.invoice_audit_events;
DROP FUNCTION IF EXISTS public.guard_discrepancy_audit_events();

-- Restore migration 008 SECURITY INVOKER definition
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

-- Restore migration 007 SECURITY INVOKER link_invoice_to_po_atomic definition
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
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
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

REVOKE ALL ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) TO authenticated;

-- Restore migration 005 table-level UPDATE/DELETE grants (delete still blocked by 008 trigger)
REVOKE UPDATE ON public.invoice_discrepancies FROM authenticated;
GRANT UPDATE, DELETE ON public.invoice_discrepancies TO authenticated;

COMMIT;
