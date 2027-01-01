-- Rollback for 007_financial_integrity_duplicate_po_guards.sql
-- Removes only the triggers/functions added in 007 and restores
-- recalculate_invoice_payment_ledger, create_invoice_bundle_atomic, and
-- link_invoice_to_po_atomic to exact migration 006 behavior.
-- Does NOT modify or delete any business data.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.

BEGIN;

DROP TRIGGER IF EXISTS trg_guard_duplicate_defect_objection ON public.defect_objections;
DROP FUNCTION IF EXISTS public.guard_duplicate_defect_objection();

DROP TRIGGER IF EXISTS trg_guard_duplicate_invoice_payments ON public.invoice_payments;
DROP FUNCTION IF EXISTS public.guard_duplicate_invoice_payments();

DROP TRIGGER IF EXISTS trg_guard_po_ownership_change ON public.purchase_orders;
DROP FUNCTION IF EXISTS public.guard_po_ownership_change();

DROP TRIGGER IF EXISTS trg_guard_invoice_integrity ON public.invoices;
DROP FUNCTION IF EXISTS public.guard_invoice_integrity();

CREATE OR REPLACE FUNCTION public.recalculate_invoice_payment_ledger(p_invoice_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_invoice_amount numeric(14,2);
  v_total_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  IF p_invoice_id IS NULL THEN
    RETURN;
  END IF;

  SELECT amount
  INTO v_invoice_amount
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

CREATE OR REPLACE FUNCTION public.create_invoice_bundle_atomic(
  p_company_id uuid,
  p_vendor_name text,
  p_udyam_number text,
  p_udyam_registration_date date,
  p_vendor_gstin text,
  p_enterprise_tier text,
  p_activity_type text,
  p_udyam_verified boolean,
  p_po_id uuid,
  p_po_number text,
  p_invoice_number text,
  p_amount numeric,
  p_subtotal numeric,
  p_tax_amount numeric,
  p_discount_amount numeric,
  p_currency text,
  p_delivery_date date,
  p_has_written_agreement boolean,
  p_agreed_credit_days integer,
  p_credit_term_basis text,
  p_document_hash text,
  p_duplicate_status text,
  p_duplicate_of_invoice_id uuid,
  p_po_match_status text,
  p_defect_objection jsonb DEFAULT NULL,
  p_line_items jsonb DEFAULT NULL,
  p_evidence jsonb DEFAULT NULL,
  p_discrepancies jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_vendor_id uuid;
  v_vendor_reused boolean := false;
  v_invoice_id uuid;
  v_norm_udyam text := NULLIF(upper(btrim(COALESCE(p_udyam_number, ''))), '');
  v_item jsonb;
  v_idx integer := 0;
BEGIN
  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace not accessible.' USING ERRCODE = '42501';
  END IF;

  SELECT v.id
  INTO v_vendor_id
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    )
  ORDER BY v.created_at, v.id
  LIMIT 1;

  IF v_vendor_id IS NOT NULL THEN
    v_vendor_reused := true;
  ELSE
    INSERT INTO public.vendors (
      company_id, name, udyam_number, udyam_registration_date, gstin,
      enterprise_tier, activity_type, eligibility_verified_at, eligibility_source
    )
    VALUES (
      p_company_id,
      btrim(p_vendor_name),
      v_norm_udyam,
      p_udyam_registration_date,
      NULLIF(upper(btrim(COALESCE(p_vendor_gstin, ''))), ''),
      p_enterprise_tier,
      p_activity_type,
      CASE WHEN p_udyam_verified THEN now() ELSE NULL END,
      CASE WHEN p_udyam_verified THEN 'User Confirmed Udyam Portal Check' ELSE NULL END
    )
    RETURNING id INTO v_vendor_id;
  END IF;

  INSERT INTO public.invoices (
    company_id, vendor_id, po_id, po_number, invoice_number, amount,
    subtotal, tax_amount, discount_amount, currency, delivery_date,
    has_written_agreement, agreed_credit_days, credit_term_basis,
    document_hash, duplicate_status, duplicate_of_invoice_id, po_match_status, status
  )
  VALUES (
    p_company_id, v_vendor_id, p_po_id, NULLIF(btrim(COALESCE(p_po_number, '')), ''),
    btrim(p_invoice_number), p_amount, p_subtotal, p_tax_amount, p_discount_amount,
    COALESCE(NULLIF(btrim(COALESCE(p_currency, '')), ''), 'INR'),
    p_delivery_date, p_has_written_agreement, p_agreed_credit_days,
    COALESCE(NULLIF(btrim(COALESCE(p_credit_term_basis, '')), ''), 'unknown'),
    NULLIF(lower(btrim(COALESCE(p_document_hash, ''))), ''),
    COALESCE(p_duplicate_status, 'none'),
    p_duplicate_of_invoice_id,
    COALESCE(p_po_match_status, 'unmatched'),
    'Pending'
  )
  RETURNING id INTO v_invoice_id;

  IF p_defect_objection IS NOT NULL AND jsonb_typeof(p_defect_objection) = 'object' THEN
    INSERT INTO public.defect_objections (
      company_id, invoice_id, objection_date, reason
    )
    VALUES (
      p_company_id,
      v_invoice_id,
      (p_defect_objection->>'objection_date')::date,
      btrim(p_defect_objection->>'reason')
    );
  END IF;

  IF p_line_items IS NOT NULL AND jsonb_typeof(p_line_items) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_line_items)
    LOOP
      v_idx := v_idx + 1;
      INSERT INTO public.invoice_line_items (
        company_id, invoice_id, line_number, description, sku, quantity,
        unit, unit_price, discount_amount, tax_rate, line_total
      )
      VALUES (
        p_company_id,
        v_invoice_id,
        COALESCE((v_item->>'line_number')::integer, v_idx),
        btrim(v_item->>'description'),
        NULLIF(btrim(COALESCE(v_item->>'sku', '')), ''),
        (v_item->>'quantity')::numeric,
        COALESCE(NULLIF(btrim(COALESCE(v_item->>'unit', '')), ''), 'NOS'),
        (v_item->>'unit_price')::numeric,
        COALESCE((v_item->>'discount_amount')::numeric, 0),
        COALESCE((v_item->>'tax_rate')::numeric, 0),
        (v_item->>'line_total')::numeric
      );
    END LOOP;
  END IF;

  IF p_evidence IS NOT NULL AND jsonb_typeof(p_evidence) = 'object' THEN
    INSERT INTO public.invoice_evidence (
      company_id, invoice_id, evidence_type, file_name, mime_type,
      file_size_bytes, sha256_hash, notes
    )
    VALUES (
      p_company_id,
      v_invoice_id,
      COALESCE(NULLIF(p_evidence->>'evidence_type', ''), 'invoice_document'),
      NULLIF(p_evidence->>'file_name', ''),
      NULLIF(p_evidence->>'mime_type', ''),
      (p_evidence->>'file_size_bytes')::integer,
      NULLIF(lower(btrim(COALESCE(p_evidence->>'sha256_hash', ''))), ''),
      NULLIF(p_evidence->>'notes', '')
    );
  END IF;

  IF p_discrepancies IS NOT NULL AND jsonb_typeof(p_discrepancies) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_discrepancies)
    LOOP
      INSERT INTO public.invoice_discrepancies (
        company_id, invoice_id, category, severity, title,
        explanation, expected_value, actual_value, status
      )
      VALUES (
        p_company_id,
        v_invoice_id,
        v_item->>'category',
        v_item->>'severity',
        v_item->>'title',
        v_item->>'explanation',
        NULLIF(v_item->>'expected_value', ''),
        NULLIF(v_item->>'actual_value', ''),
        'open'
      );
    END LOOP;
  END IF;

  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    v_invoice_id,
    'invoice_created',
    'user',
    'Saved invoice ' || btrim(p_invoice_number) || ' (INR ' || p_amount::text || ')',
    jsonb_build_object(
      'duplicateStatus', COALESCE(p_duplicate_status, 'none'),
      'poMatchStatus', COALESCE(p_po_match_status, 'unmatched'),
      'vendorReused', v_vendor_reused
    )
  );

  RETURN jsonb_build_object(
    'vendor_id', v_vendor_id,
    'vendor_reused', v_vendor_reused,
    'invoice_id', v_invoice_id
  );
END;
$$;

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
  v_item jsonb;
  v_title text;
  v_expected text;
  v_actual text;
  v_same_po_rel boolean;
BEGIN
  SELECT po_id
  INTO v_prev_po_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target invoice not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF p_po_id IS NOT NULL THEN
    PERFORM 1
    FROM public.purchase_orders
    WHERE id = p_po_id
      AND company_id = p_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_same_po_rel := (v_prev_po_id IS NOT NULL AND v_prev_po_id = p_po_id);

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
    'po_linked',
    'user',
    'Linked to ' || p_po_number || ' (' || p_po_match_status || ')',
    jsonb_build_object('poNumber', p_po_number, 'score', p_score)
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) TO authenticated;

REVOKE ALL ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) TO authenticated;

COMMIT;
