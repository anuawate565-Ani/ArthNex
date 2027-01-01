-- ArthNex Remediation Closure Pass (D5): Synthetic GST Seed Data & Sandbox Cloning
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-008 or any non-demo tenant rows.
--
-- Changes:
-- 1. Populates exact 18% intra-state synthetic GST component values on the 3 PO-linked
--    demo template invoices (company_id = 00000000-0000-0000-0000-000000000001) ONLY
--    when all GST/subtotal/tax fields are still NULL (safe idempotent backfill).
--    Leaves SHR-2027-0309 and BHF-2027-0915 NULL so both populated and unrecorded GST
--    paths remain exercised in the demo workspace.
-- 2. Replaces public.seed_judge_sandbox() so cloned judge sandboxes preserve
--    cgst_amount, sgst_amount, igst_amount, other_charges, and round_off.

BEGIN;

-- 1. Synthetic demo template GST breakdown (matches 005 PO tax arithmetic exactly)
UPDATE public.invoices
SET
  subtotal = 1016949.15,
  tax_amount = 183050.85,
  cgst_amount = 91525.43,
  sgst_amount = 91525.42,
  igst_amount = 0.00,
  other_charges = 0.00,
  round_off = 0.00
WHERE id = '20000000-0000-0000-0000-000000000001'::uuid
  AND company_id = '00000000-0000-0000-0000-000000000001'::uuid
  AND amount = 1200000.00
  AND subtotal IS NULL
  AND tax_amount IS NULL
  AND cgst_amount IS NULL
  AND sgst_amount IS NULL
  AND igst_amount IS NULL
  AND other_charges IS NULL
  AND round_off IS NULL;

UPDATE public.invoices
SET
  subtotal = 550847.46,
  tax_amount = 99152.54,
  cgst_amount = 49576.27,
  sgst_amount = 49576.27,
  igst_amount = 0.00,
  other_charges = 0.00,
  round_off = 0.00
WHERE id = '20000000-0000-0000-0000-000000000002'::uuid
  AND company_id = '00000000-0000-0000-0000-000000000001'::uuid
  AND amount = 650000.00
  AND subtotal IS NULL
  AND tax_amount IS NULL
  AND cgst_amount IS NULL
  AND sgst_amount IS NULL
  AND igst_amount IS NULL
  AND other_charges IS NULL
  AND round_off IS NULL;

UPDATE public.invoices
SET
  subtotal = 440677.97,
  tax_amount = 79322.03,
  cgst_amount = 39661.02,
  sgst_amount = 39661.01,
  igst_amount = 0.00,
  other_charges = 0.00,
  round_off = 0.00
WHERE id = '20000000-0000-0000-0000-000000000003'::uuid
  AND company_id = '00000000-0000-0000-0000-000000000001'::uuid
  AND amount = 520000.00
  AND subtotal IS NULL
  AND tax_amount IS NULL
  AND cgst_amount IS NULL
  AND sgst_amount IS NULL
  AND igst_amount IS NULL
  AND other_charges IS NULL
  AND round_off IS NULL;

-- 2. Update seed_judge_sandbox() to clone the 5 GST & charge component columns
CREATE OR REPLACE FUNCTION public.seed_judge_sandbox()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_demo_company_id CONSTANT uuid := '00000000-0000-0000-0000-000000000001'::uuid;
  v_sandbox_company_id uuid;
  v_vendor_rec record;
  v_po_rec record;
  v_po_line record;
  v_inv_rec record;
  v_inv_line record;
  v_obj_rec record;
  v_pay_rec record;
  v_evt_rec record;
  v_evd_rec record;
  v_disc_rec record;
  v_new_vendor_id uuid;
  v_new_po_id uuid;
  v_new_invoice_id uuid;
  v_mapped_po_id uuid;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to seed judge sandbox.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(v_uid::text));

  SELECT id
  INTO v_sandbox_company_id
  FROM public.companies
  WHERE owner_id = v_uid
    AND is_sandbox = true
  LIMIT 1;

  IF v_sandbox_company_id IS NOT NULL THEN
    RETURN v_sandbox_company_id;
  END IF;

  INSERT INTO public.companies (
    owner_id,
    is_sandbox,
    name,
    tax_regime,
    tax_slab_rate,
    available_cash_budget,
    rbi_bank_rate_override
  )
  SELECT
    v_uid,
    true,
    'Sahyadri Auto Components Pvt. Ltd. (Judge Sandbox)',
    c.tax_regime,
    c.tax_slab_rate,
    c.available_cash_budget,
    c.rbi_bank_rate_override
  FROM public.companies c
  WHERE c.id = v_demo_company_id
  RETURNING id INTO v_sandbox_company_id;

  IF v_sandbox_company_id IS NULL THEN
    INSERT INTO public.companies (
      owner_id,
      is_sandbox,
      name,
      tax_regime,
      tax_slab_rate,
      available_cash_budget
    )
    VALUES (
      v_uid,
      true,
      'Sahyadri Auto Components Pvt. Ltd. (Judge Sandbox)',
      'ITA_2025_37_2_G',
      25.168,
      1300000.00
    )
    RETURNING id INTO v_sandbox_company_id;
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS _po_map (
    old_id uuid PRIMARY KEY,
    new_id uuid NOT NULL
  ) ON COMMIT DROP;
  DELETE FROM _po_map WHERE old_id IS NOT NULL;

  FOR v_vendor_rec IN
    SELECT *
    FROM public.vendors
    WHERE company_id = v_demo_company_id
    ORDER BY created_at, id
  LOOP
    INSERT INTO public.vendors (
      company_id,
      name,
      udyam_number,
      udyam_registration_date,
      gstin,
      enterprise_tier,
      activity_type,
      supplier_eligibility_status,
      eligibility_reason,
      eligibility_source,
      eligibility_verified_at
    )
    VALUES (
      v_sandbox_company_id,
      v_vendor_rec.name,
      v_vendor_rec.udyam_number,
      v_vendor_rec.udyam_registration_date,
      v_vendor_rec.gstin,
      v_vendor_rec.enterprise_tier,
      v_vendor_rec.activity_type,
      v_vendor_rec.supplier_eligibility_status,
      v_vendor_rec.eligibility_reason,
      v_vendor_rec.eligibility_source,
      v_vendor_rec.eligibility_verified_at
    )
    RETURNING id INTO v_new_vendor_id;

    -- Clone POs for this vendor
    FOR v_po_rec IN
      SELECT *
      FROM public.purchase_orders
      WHERE company_id = v_demo_company_id
        AND vendor_id = v_vendor_rec.id
      ORDER BY created_at, id
    LOOP
      INSERT INTO public.purchase_orders (
        company_id, vendor_id, po_number, po_date, expected_delivery_date,
        agreed_credit_days, has_written_agreement, currency,
        subtotal, tax_amount, total_amount, status, notes
      )
      VALUES (
        v_sandbox_company_id, v_new_vendor_id, v_po_rec.po_number, v_po_rec.po_date,
        v_po_rec.expected_delivery_date, v_po_rec.agreed_credit_days,
        v_po_rec.has_written_agreement, v_po_rec.currency,
        v_po_rec.subtotal, v_po_rec.tax_amount, v_po_rec.total_amount,
        v_po_rec.status, v_po_rec.notes
      )
      RETURNING id INTO v_new_po_id;

      INSERT INTO _po_map (old_id, new_id) VALUES (v_po_rec.id, v_new_po_id);

      FOR v_po_line IN
        SELECT *
        FROM public.po_line_items
        WHERE company_id = v_demo_company_id
          AND po_id = v_po_rec.id
        ORDER BY line_number, id
      LOOP
        INSERT INTO public.po_line_items (
          company_id, po_id, line_number, description, sku,
          quantity, unit, unit_price, tax_rate, line_total
        )
        VALUES (
          v_sandbox_company_id, v_new_po_id, v_po_line.line_number, v_po_line.description,
          v_po_line.sku, v_po_line.quantity, v_po_line.unit,
          v_po_line.unit_price, v_po_line.tax_rate, v_po_line.line_total
        );
      END LOOP;
    END LOOP;

    -- Clone Invoices for this vendor (including 011 GST & charge components)
    FOR v_inv_rec IN
      SELECT *
      FROM public.invoices
      WHERE company_id = v_demo_company_id
        AND vendor_id = v_vendor_rec.id
      ORDER BY created_at, id
    LOOP
      v_mapped_po_id := NULL;
      IF v_inv_rec.po_id IS NOT NULL THEN
        SELECT new_id INTO v_mapped_po_id FROM _po_map WHERE old_id = v_inv_rec.po_id;
      END IF;

      INSERT INTO public.invoices (
        company_id, vendor_id, po_id, po_number, invoice_number, amount,
        subtotal, tax_amount, discount_amount,
        cgst_amount, sgst_amount, igst_amount, other_charges, round_off,
        currency, delivery_date, has_written_agreement, agreed_credit_days,
        credit_term_basis, status, paid_date, po_match_status, duplicate_status
      )
      VALUES (
        v_sandbox_company_id, v_new_vendor_id, v_mapped_po_id, v_inv_rec.po_number,
        v_inv_rec.invoice_number, v_inv_rec.amount,
        v_inv_rec.subtotal, v_inv_rec.tax_amount, v_inv_rec.discount_amount,
        v_inv_rec.cgst_amount, v_inv_rec.sgst_amount, v_inv_rec.igst_amount,
        v_inv_rec.other_charges, v_inv_rec.round_off,
        v_inv_rec.currency, v_inv_rec.delivery_date, v_inv_rec.has_written_agreement,
        v_inv_rec.agreed_credit_days, v_inv_rec.credit_term_basis,
        CASE WHEN v_inv_rec.status = 'Paid' THEN 'Paid' ELSE 'Pending' END,
        v_inv_rec.paid_date, v_inv_rec.po_match_status, v_inv_rec.duplicate_status
      )
      RETURNING id INTO v_new_invoice_id;

      FOR v_inv_line IN
        SELECT * FROM public.invoice_line_items
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY line_number, id
      LOOP
        INSERT INTO public.invoice_line_items (
          company_id, invoice_id, line_number, description, sku,
          quantity, unit, unit_price, discount_amount, tax_rate, line_total
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_inv_line.line_number,
          v_inv_line.description, v_inv_line.sku, v_inv_line.quantity,
          v_inv_line.unit, v_inv_line.unit_price, v_inv_line.discount_amount,
          v_inv_line.tax_rate, v_inv_line.line_total
        );
      END LOOP;

      FOR v_obj_rec IN
        SELECT * FROM public.defect_objections
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.defect_objections (
          company_id, invoice_id, objection_date, reason, resolved_date
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_obj_rec.objection_date,
          v_obj_rec.reason, v_obj_rec.resolved_date
        );
      END LOOP;

      FOR v_pay_rec IN
        SELECT * FROM public.invoice_payments
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY payment_date, id
      LOOP
        INSERT INTO public.invoice_payments (
          company_id, invoice_id, payment_date, amount, payment_mode,
          reference_number, status, notes
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_pay_rec.payment_date,
          v_pay_rec.amount, v_pay_rec.payment_mode, v_pay_rec.reference_number,
          v_pay_rec.status, v_pay_rec.notes
        );
      END LOOP;

      FOR v_disc_rec IN
        SELECT * FROM public.invoice_discrepancies
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_discrepancies (
          company_id, invoice_id, category, severity, title,
          explanation, expected_value, actual_value, status, resolved_at
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_disc_rec.category,
          v_disc_rec.severity, v_disc_rec.title, v_disc_rec.explanation,
          v_disc_rec.expected_value, v_disc_rec.actual_value, v_disc_rec.status,
          v_disc_rec.resolved_at
        );
      END LOOP;

      FOR v_evt_rec IN
        SELECT * FROM public.invoice_audit_events
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_audit_events (
          company_id, invoice_id, event_type, actor_type, summary, details
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_evt_rec.event_type,
          v_evt_rec.actor_type, v_evt_rec.summary, v_evt_rec.details
        );
      END LOOP;

      FOR v_evd_rec IN
        SELECT * FROM public.invoice_evidence
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_evidence (
          company_id, invoice_id, evidence_type, file_name,
          mime_type, file_size_bytes, sha256_hash, notes
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_evd_rec.evidence_type,
          v_evd_rec.file_name, v_evd_rec.mime_type, v_evd_rec.file_size_bytes,
          v_evd_rec.sha256_hash, v_evd_rec.notes
        );
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN v_sandbox_company_id;
END;
$$;

COMMIT;
