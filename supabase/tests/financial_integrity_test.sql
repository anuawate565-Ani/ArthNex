-- Phase 1 Financial Integrity & Duplicate / Cross-Vendor PO Guards pgTAP Suite
-- Covers F-01..F-11, M-01..M-04, L-06 (51 assertions).
-- Execute ONLY against an isolated disposable DB (never the persistent local DB
-- or hosted Supabase).
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(51);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-00000000000a',
    'authenticated', 'authenticated', 'p1-user-a@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '22222222-2222-4222-8222-00000000000b',
    'authenticated', 'authenticated', 'p1-user-b@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

-- Provision User A & User B sandbox companies and synthetic vendors/POs/invoices
INSERT INTO public.companies (id, owner_id, is_sandbox, name, tax_regime, tax_slab_rate, available_cash_budget)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', '11111111-1111-4111-8111-00000000000a', true, 'Phase 1 Co A', 'ITA_2025_37_2_G', 25.168, 1000000),
  ('bbbbbbbb-0000-4000-8000-000000000002', '22222222-2222-4222-8222-00000000000b', true, 'Phase 1 Co B', 'ITA_2025_37_2_G', 25.168, 1000000);

INSERT INTO public.vendors (id, company_id, name, udyam_number, enterprise_tier, activity_type)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Alpha', 'UDYAM-MH-26-0000001', 'Micro', 'Manufacturing'),
  ('aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Beta', 'UDYAM-MH-26-0000002', 'Small', 'Manufacturing'),
  ('bbbbbbbb-0000-4000-8000-000000000021', 'bbbbbbbb-0000-4000-8000-000000000002', 'Foreign Vendor', 'UDYAM-MH-26-0000003', 'Micro', 'Manufacturing');

INSERT INTO public.purchase_orders (id, company_id, vendor_id, po_number, po_date, agreed_credit_days, has_written_agreement, subtotal, tax_amount, total_amount)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000031', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'PO-ALPHA-01', '2027-02-01', 45, true, 100000, 0, 100000),
  ('aaaaaaaa-0000-4000-8000-000000000032', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000012', 'PO-BETA-01', '2027-02-01', 45, true, 100000, 0, 100000),
  ('bbbbbbbb-0000-4000-8000-000000000041', 'bbbbbbbb-0000-4000-8000-000000000002', 'bbbbbbbb-0000-4000-8000-000000000021', 'PO-ALPHA-01', '2027-02-01', 45, true, 100000, 0, 100000);

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, duplicate_status, status)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000051', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-ORIG-01', 100000, '2027-02-10', true, 45, 'none', 'Pending'),
  ('aaaaaaaa-0000-4000-8000-000000000052', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000012', 'INV-BETA-01', 100000, '2027-02-10', true, 45, 'none', 'Pending'),
  ('aaaaaaaa-0000-4000-8000-000000000053', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-DUP-01', 100000, '2027-02-10', true, 45, 'none', 'Pending'),
  ('aaaaaaaa-0000-4000-8000-000000000054', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000012', 'INV-LEGACY-BAD-PO', 100000, '2027-02-10', true, 45, 'none', 'Pending'),
  ('aaaaaaaa-0000-4000-8000-000000000055', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-DUP-PAID-OBJ', 100000, '2027-02-10', true, 45, 'none', 'Pending');

-- Seed pre-existing Confirmed payment and resolved defect objection on INV-DUP-01 BEFORE marking it confirmed_duplicate
INSERT INTO public.invoice_payments (id, company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000061', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-15', 25000, 'NEFT', 'HIST-DUP-PAY-1', 'Confirmed'),
  -- Active non-duplicate payment to test permitted non-duplicate DELETE
  ('aaaaaaaa-0000-4000-8000-000000000063', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000051', '2027-02-15', 10000, 'NEFT', 'ACT-DEL-PAY-1', 'Confirmed');

INSERT INTO public.defect_objections (id, company_id, invoice_id, objection_date, reason, resolved_date)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000071', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-12', 'Historical resolved objection', '2027-02-18');

-- Also seed an active objection on INV-ORIG-01 to test reassignment blocking
INSERT INTO public.defect_objections (id, company_id, invoice_id, objection_date, reason, resolved_date)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000072', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000051', '2027-02-12', 'Active objection on orig', NULL);

UPDATE public.invoices
SET duplicate_status = 'confirmed_duplicate',
    duplicate_of_invoice_id = 'aaaaaaaa-0000-4000-8000-000000000051'
WHERE id = 'aaaaaaaa-0000-4000-8000-000000000053';

-- Seed M-02 test scenario: Paid + Confirmed payment + unresolved defect objection BEFORE marking confirmed_duplicate
INSERT INTO public.defect_objections (id, company_id, invoice_id, objection_date, reason, resolved_date)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000073', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000055', '2027-02-12', 'Unresolved historical defect objection', NULL);

INSERT INTO public.invoice_payments (id, company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000064', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000055', '2027-02-16', 100000, 'RTGS', 'M02-FULL-PAY', 'Confirmed');

UPDATE public.invoices
SET duplicate_status = 'confirmed_duplicate',
    duplicate_of_invoice_id = 'aaaaaaaa-0000-4000-8000-000000000051'
WHERE id = 'aaaaaaaa-0000-4000-8000-000000000055';

-- Seed a pre-existing bad cross-vendor link + payment by temporarily disabling triggers (simulates legacy DPG data)
ALTER TABLE public.invoices DISABLE TRIGGER trg_guard_invoice_integrity;
UPDATE public.invoices
SET po_id = 'aaaaaaaa-0000-4000-8000-000000000031', -- Vendor Alpha's PO on Vendor Beta's invoice
    po_number = 'PO-ALPHA-01',
    po_match_status = 'mismatch'
WHERE id = 'aaaaaaaa-0000-4000-8000-000000000054';
ALTER TABLE public.invoices ENABLE TRIGGER trg_guard_invoice_integrity;

INSERT INTO public.invoice_payments (id, company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000062', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000054', '2027-02-15', 15000, 'NEFT', 'HIST-LEGACY-PAY-1', 'Confirmed');

-- Switch to authenticated User A
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;

-- 1. Confirmed duplicate rejects new Confirmed payment INSERT (F-04)
SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (company_id, invoice_id, payment_date, amount, payment_mode, status)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-20', 10000, 'NEFT', 'Confirmed')
  $$,
  'P0001',
  NULL,
  '1. Confirmed duplicate blocks new Confirmed payment INSERT'
);

-- 2. Confirmed duplicate blocks direct Pending payment INSERT (F-04)
SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (company_id, invoice_id, payment_date, amount, payment_mode, status)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-20', 10000, 'NEFT', 'Pending')
  $$,
  'P0001',
  NULL,
  '2. Confirmed duplicate blocks direct Pending payment INSERT'
);

-- 3. Confirmed duplicate blocks direct Reversed payment INSERT (F-04)
SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (company_id, invoice_id, payment_date, amount, payment_mode, status)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-20', 10000, 'NEFT', 'Reversed')
  $$,
  'P0001',
  NULL,
  '3. Confirmed duplicate blocks direct Reversed payment INSERT'
);

-- 4. Confirmed duplicate blocks direct settlement (status = Paid)
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET status = 'Paid', paid_date = '2027-02-20'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000053'
  $$,
  'P0001',
  NULL,
  '4. Confirmed duplicate blocks status transition to Paid'
);

-- 5. Direct INSERT of confirmed_duplicate + Paid invoice is rejected (F-01)
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, duplicate_status, status, paid_date)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-DUP-PAID-FAIL', 50000, '2027-02-10', true, 45, 'confirmed_duplicate', 'Paid', '2027-02-15')
  $$,
  'P0001',
  NULL,
  '5. Direct INSERT of confirmed_duplicate + Paid invoice is rejected'
);

-- 6. Tampering with Confirmed payment amount, invoice_id, or payment_date on duplicate is blocked (F-04/F-11)
SELECT throws_ok(
  $$
    UPDATE public.invoice_payments
    SET amount = 30000
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  'P0001',
  NULL,
  '6a. Tampering with Confirmed payment amount on confirmed duplicate is blocked'
);

SELECT throws_ok(
  $$
    UPDATE public.invoice_payments
    SET invoice_id = 'aaaaaaaa-0000-4000-8000-000000000051'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  'P0001',
  NULL,
  '6b. Reassigning payment invoice_id away from confirmed duplicate is blocked'
);

SELECT throws_ok(
  $$
    UPDATE public.invoice_payments
    SET payment_date = '2027-02-16'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  'P0001',
  NULL,
  '6c. Modifying historical payment_date on confirmed duplicate is blocked'
);

-- 7. Pre-existing Confirmed payment reversal remains allowed on confirmed duplicate
SELECT lives_ok(
  $$
    UPDATE public.invoice_payments
    SET status = 'Reversed'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  '7. Reversing pre-existing Confirmed payment on confirmed duplicate succeeds'
);

-- 8. Re-confirming a Reversed payment on confirmed duplicate is blocked
SELECT throws_ok(
  $$
    UPDATE public.invoice_payments
    SET status = 'Confirmed'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  'P0001',
  NULL,
  '8. Re-confirming a Reversed payment on confirmed duplicate is blocked'
);

-- 9. New defect objection INSERT on confirmed duplicate is blocked
SELECT throws_ok(
  $$
    INSERT INTO public.defect_objections (company_id, invoice_id, objection_date, reason)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000053', '2027-02-12', 'Test defect')
  $$,
  'P0001',
  NULL,
  '9. New defect objection INSERT on confirmed duplicate is blocked'
);

-- 10. Defect objection UPDATE bypasses on confirmed duplicate are blocked (F-02)
SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET resolved_date = NULL
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000071'
  $$,
  'P0001',
  NULL,
  '10a. Reopening a resolved defect objection on confirmed duplicate is blocked'
);

SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET objection_date = '2027-02-13'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000071'
  $$,
  'P0001',
  NULL,
  '10b. Changing objection_date on confirmed duplicate is blocked'
);

SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET invoice_id = 'aaaaaaaa-0000-4000-8000-000000000053'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000072'
  $$,
  'P0001',
  NULL,
  '10c. Reassigning an existing objection to a confirmed duplicate is blocked'
);

-- 11. Direct UPDATE setting written_objection_date on duplicate is rejected (F-01/F-02)
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET written_objection_date = '2027-02-14'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000053'
  $$,
  'P0001',
  NULL,
  '11. Direct UPDATE setting written_objection_date on duplicate is rejected'
);

-- 12. create_invoice_bundle_atomic rejects confirmed_duplicate + defect objection (F-01)
SELECT throws_ok(
  $$
    SELECT public.create_invoice_bundle_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Alpha', 'UDYAM-MH-26-0000001', NULL, NULL,
      'Micro', 'Manufacturing', false, NULL, NULL, 'INV-BUNDLE-DUP-OBJ', 50000, NULL, NULL, NULL, 'INR',
      '2027-02-10', true, 45, 'delivery', NULL, 'confirmed_duplicate', NULL, 'unmatched',
      '{"objection_date":"2027-02-12","reason":"Should fail"}'::jsonb, '[]'::jsonb, NULL, '[]'::jsonb
    )
  $$,
  'P0001',
  NULL,
  '12. create_invoice_bundle_atomic rejects confirmed_duplicate + defect_objection'
);

-- 13. create_invoice_bundle_atomic rejects cross-vendor PO (F-01)
SELECT throws_ok(
  $$
    SELECT public.create_invoice_bundle_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Beta', 'UDYAM-MH-26-0000002', NULL, NULL,
      'Small', 'Manufacturing', false, 'aaaaaaaa-0000-4000-8000-000000000031', 'PO-ALPHA-01', 'INV-BUNDLE-XV', 50000, NULL, NULL, NULL, 'INR',
      '2027-02-10', true, 45, 'delivery', NULL, 'none', NULL, 'matched',
      NULL, '[]'::jsonb, NULL, '[]'::jsonb
    )
  $$,
  '23514',
  NULL,
  '13. create_invoice_bundle_atomic rejects cross-vendor PO link'
);

-- 14. create_invoice_bundle_atomic rejects cross-company PO (F-01)
SELECT throws_ok(
  $$
    SELECT public.create_invoice_bundle_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Alpha', 'UDYAM-MH-26-0000001', NULL, NULL,
      'Micro', 'Manufacturing', false, 'bbbbbbbb-0000-4000-8000-000000000041', 'PO-ALPHA-01', 'INV-BUNDLE-XC', 50000, NULL, NULL, NULL, 'INR',
      '2027-02-10', true, 45, 'delivery', NULL, 'none', NULL, 'matched',
      NULL, '[]'::jsonb, NULL, '[]'::jsonb
    )
  $$,
  '42501',
  NULL,
  '14. create_invoice_bundle_atomic rejects cross-company PO link'
);

-- 15. Cross-vendor PO link rejected on direct UPDATE and link_invoice_to_po_atomic
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET po_id = 'aaaaaaaa-0000-4000-8000-000000000031', po_number = 'PO-ALPHA-01'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000052'
  $$,
  '23514',
  NULL,
  '15a. Cross-vendor PO link is rejected by trigger on direct UPDATE'
);

SELECT throws_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000052',
      'aaaaaaaa-0000-4000-8000-000000000031',
      'PO-ALPHA-01',
      'mismatch',
      '[]'::jsonb,
      0
    )
  $$,
  '23514',
  NULL,
  '15b. Cross-vendor PO link is rejected by link_invoice_to_po_atomic'
);

-- 16. Same-vendor same-company PO link, safe UNLINK (F-06), and relink succeed
SELECT lives_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000051',
      'aaaaaaaa-0000-4000-8000-000000000031',
      'PO-ALPHA-01',
      'matched',
      '[]'::jsonb,
      100
    )
  $$,
  '16a. Same-vendor same-company PO link succeeds'
);

SELECT lives_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000051',
      NULL,
      NULL,
      'unmatched',
      '[]'::jsonb,
      0
    )
  $$,
  '16b. Unlinking PO with NULL p_po_id/p_po_number writes non-null audit summary safely'
);

SELECT is(
  (
    SELECT summary
    FROM public.invoice_audit_events
    WHERE invoice_id = 'aaaaaaaa-0000-4000-8000-000000000051'
      AND event_type = 'po_unlinked'
    ORDER BY created_at DESC
    LIMIT 1
  ),
  'Unlinked from purchase order',
  '16c. PO unlink audit summary equals exact expected message'
);

-- Relink for subsequent ownership test
DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  'aaaaaaaa-0000-4000-8000-000000000001',
  'aaaaaaaa-0000-4000-8000-000000000051',
  'aaaaaaaa-0000-4000-8000-000000000031',
  'PO-ALPHA-01',
  'matched',
  '[]'::jsonb,
  100
); END $$;

-- 17. Existing bad cross-vendor invoice can undergo unrelated safe UPDATE & payment reversal (F-01)
SELECT lives_ok(
  $$
    UPDATE public.invoices
    SET rule_applied_note = 'Safe unrelated audit note'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000054'
  $$,
  '17a. Existing bad cross-vendor invoice allows unrelated safe UPDATE'
);

SELECT lives_ok(
  $$
    UPDATE public.invoice_payments
    SET status = 'Reversed'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000062'
  $$,
  '17b. Existing bad cross-vendor invoice payment can be reversed'
);

-- 18. Changing PO vendor_id while referenced by linked invoice, and changing invoice vendor_id to bypass PO validation, are rejected
SELECT throws_ok(
  $$
    UPDATE public.purchase_orders
    SET vendor_id = 'aaaaaaaa-0000-4000-8000-000000000012'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000031'
  $$,
  '23514',
  NULL,
  '18a. Changing PO vendor_id while referenced by linked invoice is rejected'
);

SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET vendor_id = 'aaaaaaaa-0000-4000-8000-000000000012'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000051'
  $$,
  '23514',
  NULL,
  '18b. Changing invoice vendor_id cannot bypass PO ownership validation'
);

-- 19. Cross-company PO link is rejected (tenant isolation)
SELECT throws_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000051',
      'bbbbbbbb-0000-4000-8000-000000000041',
      'PO-ALPHA-01',
      'matched',
      '[]'::jsonb,
      100
    )
  $$,
  '42501',
  NULL,
  '19a. Cross-company PO link is rejected by tenant check'
);

-- 19b. Changing invoice company_id cannot bypass PO validation (rejected under RLS/trigger)
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET company_id = 'bbbbbbbb-0000-4000-8000-000000000002'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000051'
  $$,
  '42501',
  NULL,
  '19b. Changing invoice company_id cannot bypass PO validation'
);

-- 19c. User B cannot invoke link_invoice_to_po_atomic on User A invoice (cross-tenant isolation)
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-00000000000b', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-00000000000b","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000051',
      'aaaaaaaa-0000-4000-8000-000000000031',
      'PO-ALPHA-01',
      'matched',
      '[]'::jsonb,
      100
    )
  $$,
  'P0002',
  NULL,
  '19c. User B cannot link User A invoice via link_invoice_to_po_atomic'
);

-- 20. Ambiguous vendor identity refuses automatic PO link in create_invoice_bundle_atomic (F-05)
RESET ROLE;
INSERT INTO public.vendors (id, company_id, name, udyam_number, enterprise_tier, activity_type)
VALUES
  ('aaaaaaaa-0000-4000-8000-000000000013', 'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Alpha', 'UDYAM-MH-26-0000099', 'Micro', 'Manufacturing');

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$
    SELECT public.create_invoice_bundle_atomic(
      'aaaaaaaa-0000-4000-8000-000000000001', 'Vendor Alpha', NULL, NULL, NULL,
      'Micro', 'Manufacturing', false, 'aaaaaaaa-0000-4000-8000-000000000031', 'PO-ALPHA-01', 'INV-AMB-VENDOR', 50000, NULL, NULL, NULL, 'INR',
      '2027-02-10', true, 45, 'delivery', NULL, 'none', NULL, 'matched',
      NULL, '[]'::jsonb, NULL, '[]'::jsonb
    )
  $$,
  '23514',
  NULL,
  '20. Ambiguous vendor match refuses automatic PO link in create_invoice_bundle_atomic'
);

-- =========================================================================
-- M-04 Extended Assertions (21–39): M-01, M-02, M-03, L-06, Function Security
-- =========================================================================

-- 21. Direct INSERT with confirmed_duplicate + Disputed is rejected (M-04 A.1)
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, duplicate_status, status)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-DUP-DISP-FAIL', 50000, '2027-02-10', true, 45, 'confirmed_duplicate', 'Disputed')
  $$,
  'P0001',
  NULL,
  '21. Direct INSERT with confirmed_duplicate + Disputed is rejected'
);

-- 22. Direct INSERT with confirmed_duplicate + written_objection_date is rejected (M-04 A.2)
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, duplicate_status, status, written_objection_date)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000011', 'INV-DUP-OBJ-DATE-FAIL', 50000, '2027-02-10', true, 45, 'confirmed_duplicate', 'Pending', '2027-02-12')
  $$,
  'P0001',
  NULL,
  '22. Direct INSERT with confirmed_duplicate + written_objection_date is rejected'
);

-- 23. Clearing objection_resolution_date on a confirmed duplicate is rejected (M-04 A.3)
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET objection_resolution_date = NULL
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000053'
  $$,
  'P0001',
  NULL,
  '23. Clearing objection_resolution_date on a confirmed duplicate is rejected'
);

-- 24. Updating an open objection on a confirmed duplicate without resolving it is rejected (M-04 B.5)
SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET reason = 'Edited without resolving'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000073'
  $$,
  'P0001',
  NULL,
  '24. Updating an open objection on confirmed_duplicate without resolving it is rejected'
);

-- 25. Changing an already-set resolved_date on a confirmed duplicate is rejected (M-04 B.6)
SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET resolved_date = '2027-02-19'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000071'
  $$,
  'P0001',
  NULL,
  '25. Changing an already-set resolved_date on confirmed_duplicate is rejected'
);

-- 26. Changing defect_objections.company_id is rejected (M-04 B.7)
SELECT throws_ok(
  $$
    UPDATE public.defect_objections
    SET company_id = 'bbbbbbbb-0000-4000-8000-000000000002'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000071'
  $$,
  '42501',
  NULL,
  '26. Changing defect_objections.company_id is rejected'
);

-- 27. Changing invoice_payments.company_id is rejected (M-04 C.10)
SELECT throws_ok(
  $$
    UPDATE public.invoice_payments
    SET company_id = 'bbbbbbbb-0000-4000-8000-000000000002'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  '42501',
  NULL,
  '27. Changing invoice_payments.company_id is rejected'
);

-- 28. M-01: DELETE payment history on confirmed_duplicate is rejected
SELECT throws_ok(
  $$
    DELETE FROM public.invoice_payments
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'
  $$,
  'P0001',
  NULL,
  '28. M-01: Deleting historical payment on confirmed_duplicate is rejected'
);

-- 29. M-01: DELETE objection history on confirmed_duplicate is rejected
SELECT throws_ok(
  $$
    DELETE FROM public.defect_objections
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000071'
  $$,
  'P0001',
  NULL,
  '29. M-01: Deleting historical defect objection on confirmed_duplicate is rejected'
);

-- 30. M-01: Deleting permitted non-duplicate payment succeeds and recalculates paid_amount
SELECT lives_ok(
  $$
    DELETE FROM public.invoice_payments
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000063'
  $$,
  '30. M-01: Deleting permitted non-duplicate payment continues to succeed'
);

-- 31. M-01: Cross-tenant DELETE on another tenant payment is denied by RLS (0 rows affected)
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-00000000000b', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-00000000000b","role":"authenticated","is_anonymous":true}', true); END $$;
DELETE FROM public.invoice_payments WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061';
RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM public.invoice_payments WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'),
  1,
  '31. M-01: Cross-tenant DELETE cannot remove User A payment record'
);

-- 32. M-02: Reversing Confirmed -> Reversed on Paid + unresolved-objection confirmed_duplicate succeeds
--           without transitioning to Disputed or leaving stale Paid status
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT lives_ok(
  $$
    UPDATE public.invoice_payments
    SET status = 'Reversed'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000064'
  $$,
  '32a. M-02: Confirmed -> Reversed succeeds on Paid + unresolved-objection confirmed_duplicate'
);

SELECT is(
  (
    SELECT i.status || '|' || i.paid_amount::text || '|' || i.duplicate_status || '|' || COALESCE(i.paid_date::text, 'NULL')
      || '|obj=' || (SELECT count(*)::text FROM public.defect_objections d WHERE d.invoice_id = i.id AND d.resolved_date IS NULL)
    FROM public.invoices i
    WHERE i.id = 'aaaaaaaa-0000-4000-8000-000000000055'
  ),
  'Pending|0.00|confirmed_duplicate|NULL|obj=1',
  '32b. M-02: Reversal sets Pending/paid=0/paid_date=NULL, preserves confirmed_duplicate and unresolved objection'
);

-- 33. M-04 B.8: One-time closing of pre-existing open objection on confirmed_duplicate succeeds and preserves row
SELECT lives_ok(
  $$
    UPDATE public.defect_objections
    SET resolved_date = '2027-02-20'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000073'
  $$,
  '33. M-04 B.8: One-time closing of pre-existing open objection on confirmed_duplicate succeeds'
);

-- 34. M-04 D.15: Changing purchase_orders.company_id while linked invoice references it is rejected (trigger check)
RESET ROLE;
SELECT throws_ok(
  $$
    UPDATE public.purchase_orders
    SET company_id = 'bbbbbbbb-0000-4000-8000-000000000002'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000031'
  $$,
  '23514',
  NULL,
  '34. M-04 D.15: Changing PO company_id while linked invoice references it is rejected'
);

-- 35. L-06: link_invoice_to_po_atomic with p_po_id NULL and populated p_po_number emits po_reference_unmatched
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;
DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  'aaaaaaaa-0000-4000-8000-000000000001',
  'aaaaaaaa-0000-4000-8000-000000000052',
  NULL,
  'PO-MISSING-99',
  'unmatched',
  '[]'::jsonb,
  0
); END $$;
SELECT is(
  (
    SELECT event_type || '|' || summary
    FROM public.invoice_audit_events
    WHERE invoice_id = 'aaaaaaaa-0000-4000-8000-000000000052'
      AND event_type = 'po_reference_unmatched'
    ORDER BY created_at DESC
    LIMIT 1
  ),
  'po_reference_unmatched|PO reference PO-MISSING-99 unmatched (unmatched)',
  '35. L-06: Unmatched PO reference emits po_reference_unmatched event and clear summary'
);

-- 36–39. M-04 E: Function security assertions (empty search_path, expected security mode, least-privilege grants)
RESET ROLE;
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'guard_invoice_integrity',
        'guard_po_ownership_change',
        'guard_duplicate_invoice_payments',
        'guard_duplicate_defect_objection',
        'recalculate_invoice_payment_ledger',
        'create_invoice_bundle_atomic',
        'link_invoice_to_po_atomic'
      )
      AND 'search_path=""' = ANY(p.proconfig)
      AND (
        p.proname = 'link_invoice_to_po_atomic'
        OR p.prosecdef = false
      )
  ),
  7,
  '36. M-04 E: All 7 Phase 1 functions enforce empty search_path (6 INVOKER; link_invoice_to_po_atomic DEFINER post-009)'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'guard_invoice_integrity',
        'guard_po_ownership_change',
        'guard_duplicate_invoice_payments',
        'guard_duplicate_defect_objection',
        'recalculate_invoice_payment_ledger',
        'create_invoice_bundle_atomic',
        'link_invoice_to_po_atomic'
      )
      AND (
        has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('public', p.oid, 'EXECUTE')
      )
  ),
  0,
  '37. M-04 E: Zero PUBLIC or anon EXECUTE grants on any Phase 1 function'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'guard_invoice_integrity',
        'guard_po_ownership_change',
        'guard_duplicate_invoice_payments',
        'guard_duplicate_defect_objection'
      )
      AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  ),
  0,
  '38. M-04 E: Authenticated role cannot directly invoke any of the 4 trigger functions'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'recalculate_invoice_payment_ledger',
        'create_invoice_bundle_atomic',
        'link_invoice_to_po_atomic'
      )
      AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  ),
  3,
  '39. M-04 E: Authenticated role can execute both atomic RPCs and payment recalculation helper'
);

SELECT * FROM finish();
ROLLBACK;
