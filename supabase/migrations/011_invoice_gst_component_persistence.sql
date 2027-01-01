-- ArthNex Final Critical Remediation — C-2: Invoice GST Component Persistence
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-010 or rewrite any existing invoice rows.
-- NOT APPLIED to persistent local Supabase or hosted Supabase.

BEGIN;

-- 1. Add nullable precision-safe GST & charge component columns to public.invoices
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS cgst_amount numeric(14,2)
    CHECK (cgst_amount IS NULL OR cgst_amount >= 0),
  ADD COLUMN IF NOT EXISTS sgst_amount numeric(14,2)
    CHECK (sgst_amount IS NULL OR sgst_amount >= 0),
  ADD COLUMN IF NOT EXISTS igst_amount numeric(14,2)
    CHECK (igst_amount IS NULL OR igst_amount >= 0),
  ADD COLUMN IF NOT EXISTS other_charges numeric(14,2)
    CHECK (other_charges IS NULL OR other_charges >= 0),
  ADD COLUMN IF NOT EXISTS round_off numeric(10,2);

-- 2. Replace create_invoice_bundle_atomic with 5 optional trailing component params
-- (DEFAULT NULL preserves full backward compatibility for existing callers).
DROP FUNCTION IF EXISTS public.create_invoice_bundle_atomic(
  uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric,
  numeric, numeric, numeric, text, date, boolean, integer, text, text, text,
  uuid, text, jsonb, jsonb, jsonb, jsonb
);

DROP FUNCTION IF EXISTS public.create_invoice_bundle_atomic(
  uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric,
  numeric, numeric, numeric, text, date, boolean, integer, text, text, text,
  uuid, text, jsonb, jsonb, jsonb, jsonb, numeric, numeric, numeric, numeric, numeric
);

CREATE FUNCTION public.create_invoice_bundle_atomic(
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
  p_discrepancies jsonb DEFAULT NULL,
  p_cgst_amount numeric DEFAULT NULL,
  p_sgst_amount numeric DEFAULT NULL,
  p_igst_amount numeric DEFAULT NULL,
  p_other_charges numeric DEFAULT NULL,
  p_round_off numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_vendor_id uuid;
  v_vendor_match_count integer := 0;
  v_vendor_reused boolean := false;
  v_invoice_id uuid;
  v_po_vendor_id uuid;
  v_norm_udyam text := NULLIF(upper(btrim(COALESCE(p_udyam_number, ''))), '');
  v_item jsonb;
  v_idx integer := 0;
BEGIN
  IF COALESCE(p_duplicate_status, 'none') = 'confirmed_duplicate'
     AND p_defect_objection IS NOT NULL
     AND jsonb_typeof(p_defect_objection) = 'object' THEN
    RAISE EXCEPTION
      'Confirmed duplicate invoice cannot receive new statutory defect objections.'
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace not accessible.' USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::integer
  INTO v_vendor_match_count
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    );

  IF v_vendor_match_count > 1 AND p_po_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Ambiguous vendor identity: refusing automatic Purchase Order link.'
      USING ERRCODE = '23514';
  END IF;

  SELECT v.id
  INTO v_vendor_id
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    )
  ORDER BY v.created_at ASC, v.id ASC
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

  IF p_po_id IS NOT NULL THEN
    SELECT po.vendor_id
    INTO v_po_vendor_id
    FROM public.purchase_orders po
    WHERE po.id = p_po_id
      AND po.company_id = p_company_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM v_vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  INSERT INTO public.invoices (
    company_id, vendor_id, po_id, po_number, invoice_number, amount,
    subtotal, tax_amount, cgst_amount, sgst_amount, igst_amount,
    other_charges, round_off, discount_amount, currency, delivery_date,
    has_written_agreement, agreed_credit_days, credit_term_basis,
    document_hash, duplicate_status, duplicate_of_invoice_id, po_match_status, status
  )
  VALUES (
    p_company_id, v_vendor_id, p_po_id, NULLIF(btrim(COALESCE(p_po_number, '')), ''),
    btrim(p_invoice_number), p_amount, p_subtotal, p_tax_amount,
    p_cgst_amount, p_sgst_amount, p_igst_amount, p_other_charges, p_round_off,
    p_discount_amount,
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

REVOKE ALL ON FUNCTION public.create_invoice_bundle_atomic(
  uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric,
  numeric, numeric, numeric, text, date, boolean, integer, text, text, text,
  uuid, text, jsonb, jsonb, jsonb, jsonb, numeric, numeric, numeric, numeric, numeric
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_invoice_bundle_atomic(
  uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric,
  numeric, numeric, numeric, text, date, boolean, integer, text, text, text,
  uuid, text, jsonb, jsonb, jsonb, jsonb, numeric, numeric, numeric, numeric, numeric
) TO authenticated;

COMMIT;
