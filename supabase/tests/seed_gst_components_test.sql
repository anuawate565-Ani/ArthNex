-- Remediation Closure Pass (D5): Synthetic Demo GST Seed & Sandbox Cloning pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..015.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(8);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '99999999-9999-4999-8999-99999999990a',
  'authenticated', 'authenticated', 'd5-judge@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
)
ON CONFLICT (id) DO NOTHING;

-- 1. Demo template PO-linked invoices have exact GST components summing to invoice amount
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices
    WHERE company_id = '00000000-0000-0000-0000-000000000001'::uuid
      AND id IN (
        '20000000-0000-0000-0000-000000000001'::uuid,
        '20000000-0000-0000-0000-000000000002'::uuid,
        '20000000-0000-0000-0000-000000000003'::uuid
      )
      AND subtotal IS NOT NULL
      AND tax_amount IS NOT NULL
      AND cgst_amount IS NOT NULL
      AND sgst_amount IS NOT NULL
      AND igst_amount = 0.00
      AND other_charges = 0.00
      AND round_off = 0.00
      AND (cgst_amount + sgst_amount + igst_amount) = tax_amount
      AND (subtotal + tax_amount + other_charges + round_off) = amount
  ),
  3,
  '1. All 3 PO-linked demo template invoices have balanced synthetic GST components'
);

-- 2. APX and VEG demo invoice taxes match their PO tax amounts verbatim
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices i
    JOIN public.purchase_orders p
      ON p.company_id = i.company_id AND p.id = i.po_id
    WHERE i.company_id = '00000000-0000-0000-0000-000000000001'::uuid
      AND i.id IN (
        '20000000-0000-0000-0000-000000000001'::uuid,
        '20000000-0000-0000-0000-000000000003'::uuid
      )
      AND i.subtotal = p.subtotal
      AND i.tax_amount = p.tax_amount
      AND i.amount = p.total_amount
  ),
  2,
  '2. APX and VEG demo invoices match PO subtotal, tax_amount, and total_amount'
);

-- 3. Non-PO demo invoices retain NULL GST components (unrecorded state preserved)
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices
    WHERE company_id = '00000000-0000-0000-0000-000000000001'::uuid
      AND id IN (
        '20000000-0000-0000-0000-000000000004'::uuid,
        '20000000-0000-0000-0000-000000000005'::uuid
      )
      AND cgst_amount IS NULL
      AND sgst_amount IS NULL
      AND igst_amount IS NULL
      AND other_charges IS NULL
      AND round_off IS NULL
  ),
  2,
  '3. Non-PO demo invoices preserve NULL GST components'
);

-- 4. seed_judge_sandbox() clones GST components into a fresh judge sandbox
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-99999999990a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-99999999990a","role":"authenticated","is_anonymous":true}', true); END $$;
DO $$ BEGIN PERFORM set_config('d5.sandbox_id', public.seed_judge_sandbox()::text, true); END $$;

SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices s
    JOIN public.invoices d
      ON d.company_id = '00000000-0000-0000-0000-000000000001'::uuid
     AND d.invoice_number = s.invoice_number
    WHERE s.company_id = current_setting('d5.sandbox_id')::uuid
      AND s.invoice_number IN ('APX-2027-0118', 'KAV-2027-0402', 'VEG-2027-0881')
      AND s.subtotal = d.subtotal
      AND s.tax_amount = d.tax_amount
      AND s.cgst_amount = d.cgst_amount
      AND s.sgst_amount = d.sgst_amount
      AND s.igst_amount = d.igst_amount
      AND s.other_charges = d.other_charges
      AND s.round_off = d.round_off
      AND s.amount = d.amount
  ),
  3,
  '4. Cloned sandbox invoices preserve exact GST & charge component values'
);

-- 5. Unrecorded GST demo invoices remain NULL in the cloned sandbox
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices
    WHERE company_id = current_setting('d5.sandbox_id')::uuid
      AND invoice_number IN ('SHR-2027-0309', 'BHF-2027-0915')
      AND cgst_amount IS NULL
      AND sgst_amount IS NULL
      AND igst_amount IS NULL
      AND other_charges IS NULL
      AND round_off IS NULL
  ),
  2,
  '5. Cloned sandbox keeps NULL GST components on unrecorded demo invoices'
);

-- 6. Cloned sandbox preserves exact 5 invoices, 3 POs, and existing partial payment / dispute
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices
    WHERE company_id = current_setting('d5.sandbox_id')::uuid
  ),
  5,
  '6. Cloned sandbox contains all 5 synthetic demo invoices'
);

SELECT is(
  (
    SELECT (
      (SELECT count(*)::int FROM public.purchase_orders WHERE company_id = current_setting('d5.sandbox_id')::uuid AND po_number <> 'DEMO-100') = 3
      AND (SELECT count(*)::int FROM public.purchase_orders WHERE company_id = current_setting('d5.sandbox_id')::uuid AND po_number = 'DEMO-100') = 1
      AND (SELECT count(*)::int FROM public.defect_objections WHERE company_id = current_setting('d5.sandbox_id')::uuid) = 1
      AND (SELECT count(*)::int FROM public.invoice_payments WHERE company_id = current_setting('d5.sandbox_id')::uuid) = 1
    )
  ),
  true,
  '7. Cloned sandbox preserves POs (plus 019 DEMO-100), defect objection, and partial payment semantics'
);

-- 8. Cloned sandbox invoice rows are isolated from the demo template company ID
SELECT is(
  (
    SELECT (
      current_setting('d5.sandbox_id')::uuid <> '00000000-0000-0000-0000-000000000001'::uuid
      AND (SELECT owner_id FROM public.companies WHERE id = current_setting('d5.sandbox_id')::uuid) = '99999999-9999-4999-8999-99999999990a'::uuid
      AND (SELECT is_sandbox FROM public.companies WHERE id = current_setting('d5.sandbox_id')::uuid) = true
    )
  ),
  true,
  '8. Sandbox company is strictly isolated under the judge owner_id'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
