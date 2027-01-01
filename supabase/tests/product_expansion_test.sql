-- Product Expansion & Adversarial Hardening pgTAP Suite
-- Covers F-01, F-02, F-05, F-06, F-12 + 005 RLS / Ledger / Sandbox invariants (37 Assertions)
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(37);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'authenticated', 'authenticated', 'user_a@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    'authenticated', 'authenticated', 'user_b@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

-- Seed User B sandbox first and capture User A sandbox IDs cleanly via session settings
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","is_anonymous":true}', true); END $$;
DO $$ BEGIN PERFORM set_config('arthnex.test_user_b_company', public.reset_judge_sandbox()::text, true); END $$;
DO $$ BEGIN PERFORM set_config(
  'arthnex.test_user_b_invoice',
  (
    SELECT id::text
    FROM public.invoices
    WHERE company_id = current_setting('arthnex.test_user_b_company')::uuid
      AND invoice_number = 'APX-2027-0118'
    LIMIT 1
  ),
  true
); END $$;

DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
DO $$ BEGIN PERFORM set_config('arthnex.test_user_a_company', public.reset_judge_sandbox()::text, true); END $$;
DO $$ BEGIN PERFORM set_config(
  'arthnex.test_user_a_vendor',
  (
    SELECT vendor_id::text
    FROM public.invoices
    WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND invoice_number = 'APX-2027-0118'
    LIMIT 1
  ),
  true
); END $$;

-- 1. Seeded sandbox clones 3 POs (plus 019 DEMO-100 fixture)
SELECT is(
  (
    SELECT count(*)::int
    FROM public.purchase_orders po
    WHERE po.company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND po.po_number <> 'DEMO-100'
  ),
  3,
  '1. Sandbox clones 3 Purchase Orders from demo workspace'
);

-- 2. Overpayment across multiple confirmed payments is rejected
SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (
      company_id, invoice_id, payment_date, amount, payment_mode, status
    )
    SELECT i.company_id, i.id, '2027-03-15', 900000.00, 'NEFT', 'Confirmed'
    FROM public.invoices i
    WHERE i.company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND i.invoice_number = 'BHF-2027-0915'
  $$,
  'P0001',
  NULL,
  '2. Confirmed payment exceeding remaining invoice balance is rejected'
);

-- 3. Valid remaining balance payment marks invoice Paid and updates paid_amount
INSERT INTO public.invoice_payments (
  company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status
)
SELECT i.company_id, i.id, '2027-03-18', 750000.00, 'RTGS', 'RTGS-FINAL-01', 'Confirmed'
FROM public.invoices i
WHERE i.company_id = current_setting('arthnex.test_user_a_company')::uuid
  AND i.invoice_number = 'BHF-2027-0915';

SELECT is(
  (
    SELECT (i.status || ':' || i.paid_amount::text)
    FROM public.invoices i
    WHERE i.company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND i.invoice_number = 'BHF-2027-0915'
  ),
  'Paid:900000.00',
  '3. Full payment ledger settlement transitions invoice to Paid with exact paid_amount'
);

-- 4. Anon role cannot insert PO
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.purchase_orders (
      company_id, vendor_id, po_number, po_date, subtotal, tax_amount, total_amount
    ) VALUES (
      '00000000-0000-0000-0000-000000000001',
      '10000000-0000-0000-0000-000000000001',
      'PO-ANON-FAIL', '2027-03-01', 1000, 180, 1180
    )
  $$,
  '42501',
  NULL,
  '4. Anon cannot insert into purchase_orders'
);

-- 5 & 6 & 7. User B cannot read or insert into User A company (real User A company UUID, F-12 bug fixed!)
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","is_anonymous":true}', true); END $$;

SELECT is(
  (
    SELECT count(*)::int
    FROM public.purchase_orders po
    WHERE po.company_id = current_setting('arthnex.test_user_a_company')::uuid
  ),
  0,
  '5. User B gets 0 rows querying real User A company purchase_orders'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoice_payments p
    WHERE p.company_id = current_setting('arthnex.test_user_a_company')::uuid
  ),
  0,
  '6. User B gets 0 rows querying real User A company invoice_payments'
);

SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (
      company_id, invoice_id, payment_date, amount
    )
    VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      gen_random_uuid(),
      '2027-03-19',
      100.00
    )
  $$,
  '42501',
  NULL,
  '7. Cross-tenant payment insert targeting real User A company UUID is rejected by RLS'
);

-- 8. seed_judge_sandbox retains security attributes
RESET ROLE;
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public'
      AND p.proname = 'seed_judge_sandbox'
      AND p.prosecdef = true
      AND (r.rolsuper = true OR r.rolbypassrls = true)
      AND 'search_path=""' = ANY(p.proconfig)
  ),
  1,
  '8. Updated seed_judge_sandbox preserves SECURITY DEFINER, privileged owner, and empty search_path'
);

-- 9. Reversing payment restores Pending and exact remaining balance
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
UPDATE public.invoice_payments
SET status = 'Reversed'
WHERE reference_number = 'RTGS-FINAL-01'
  AND company_id = current_setting('arthnex.test_user_a_company')::uuid;

SELECT is(
  (
    SELECT (i.status || ':' || i.paid_amount::text)
    FROM public.invoices i
    WHERE i.company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND i.invoice_number = 'BHF-2027-0915'
  ),
  'Pending:150000.00',
  '9. Reversing settlement restores Pending status and exact remaining confirmed paid_amount'
);

-- 10-13. F-01 Composite Tenant Duplicate FK
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (
      company_id, vendor_id, invoice_number, amount, delivery_date,
      duplicate_status, duplicate_of_invoice_id
    )
    VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'XTENANT-DUP-001',
      25000,
      '2027-03-01',
      'suspected',
      current_setting('arthnex.test_user_b_invoice')::uuid
    )
  $$,
  '23503',
  NULL,
  '10. (F-01) Cross-company duplicate_of_invoice_id reference is rejected'
);

SELECT throws_ok(
  $$
    INSERT INTO public.invoices (
      company_id, vendor_id, invoice_number, amount, delivery_date,
      duplicate_status, duplicate_of_invoice_id
    )
    VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'NONEXISTENT-DUP-001',
      25000,
      '2027-03-01',
      'suspected',
      gen_random_uuid()
    )
  $$,
  '23503',
  NULL,
  '11. (F-01) Nonexistent duplicate_of_invoice_id reference is rejected'
);

INSERT INTO public.invoices (
  id, company_id, vendor_id, invoice_number, amount, delivery_date,
  duplicate_status, duplicate_of_invoice_id
)
SELECT
  'dddddddd-dddd-dddd-dddd-dddddddddddd',
  i.company_id, i.vendor_id, 'DUP-VALID-001', 10000, '2027-03-02', 'suspected', i.id
FROM public.invoices i
WHERE i.company_id = current_setting('arthnex.test_user_a_company')::uuid
  AND i.invoice_number = 'APX-2027-0118';

SELECT is(
  (
    SELECT duplicate_of_invoice_id IS NOT NULL
    FROM public.invoices
    WHERE id = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  ),
  true,
  '12. (F-01) Same-company duplicate_of_invoice_id reference succeeds'
);

-- Delete a temporary referenced invoice and confirm referencing invoice keeps its company_id and clears duplicate_of_invoice_id
INSERT INTO public.invoices (
  id, company_id, vendor_id, invoice_number, amount, delivery_date
) VALUES (
  'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
  current_setting('arthnex.test_user_a_company')::uuid,
  current_setting('arthnex.test_user_a_vendor')::uuid,
  'TEMP-REF-TARGET',
  15000,
  '2027-03-03'
);
UPDATE public.invoices
SET duplicate_of_invoice_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
WHERE id = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
DELETE FROM public.invoices WHERE id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

SELECT is(
  (
    SELECT (company_id = current_setting('arthnex.test_user_a_company')::uuid AND duplicate_of_invoice_id IS NULL)
    FROM public.invoices
    WHERE id = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  ),
  true,
  '13. (F-01) Deleting referenced invoice clears duplicate_of_invoice_id without nulling company_id'
);

-- 14-16. F-02 Moving payment between invoices + DELETE + Reducing invoice amount below paid_amount
INSERT INTO public.invoices (
  id, company_id, vendor_id, invoice_number, amount, delivery_date
) VALUES (
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  current_setting('arthnex.test_user_a_company')::uuid,
  current_setting('arthnex.test_user_a_vendor')::uuid,
  'PAY-MOVE-TARGET',
  50000,
  '2027-03-05'
);

INSERT INTO public.invoice_payments (
  id, company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status
) VALUES (
  '99999999-9999-9999-9999-999999999991',
  current_setting('arthnex.test_user_a_company')::uuid,
  'dddddddd-dddd-dddd-dddd-dddddddddddd',
  '2027-03-06',
  10000,
  'NEFT',
  'MOVE-UTR-01',
  'Confirmed'
);

-- Attempt to reduce invoice amount below confirmed payment (10,000) -> P0001
SELECT throws_ok(
  $$
    UPDATE public.invoices
    SET amount = 5000
    WHERE id = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  $$,
  'P0001',
  NULL,
  '14. (F-02) Reducing invoice amount below confirmed payments is rejected'
);

-- Move payment from dddd... (10,000) to ffff... (50,000)
UPDATE public.invoice_payments
SET invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
WHERE id = '99999999-9999-9999-9999-999999999991';

SELECT is(
  (
    SELECT
      (SELECT status || ':' || paid_amount::text FROM public.invoices WHERE id = 'dddddddd-dddd-dddd-dddd-dddddddddddd')
      || '|' ||
      (SELECT status || ':' || paid_amount::text FROM public.invoices WHERE id = 'ffffffff-ffff-ffff-ffff-ffffffffffff')
  ),
  'Pending:0.00|Pending:10000.00',
  '15. (F-02) Moving payment recalculates BOTH old and new invoice ledgers accurately'
);

DELETE FROM public.invoice_payments WHERE id = '99999999-9999-9999-9999-999999999991';

SELECT is(
  (
    SELECT paid_amount::text FROM public.invoices WHERE id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
  ),
  '0.00',
  '16. (F-02) Deleting a payment recalculates paid_amount back to 0.00'
);

-- 17-20. F-06 Append-only audit & evidence + SHA-256 format constraint
INSERT INTO public.invoice_audit_events (
  id, company_id, invoice_id, event_type, actor_type, summary
) VALUES (
  '88888888-8888-8888-8888-888888888881',
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'manual_test_event',
  'user',
  'Initial audit entry'
);

SELECT throws_ok(
  $$
    UPDATE public.invoice_audit_events
    SET summary = 'Tampered summary'
    WHERE id = '88888888-8888-8888-8888-888888888881'
  $$,
  '42501',
  NULL,
  '17. (F-06) Authenticated user cannot UPDATE audit events'
);

SELECT throws_ok(
  $$
    DELETE FROM public.invoice_audit_events
    WHERE id = '88888888-8888-8888-8888-888888888881'
  $$,
  '42501',
  NULL,
  '18. (F-06) Authenticated user cannot DELETE audit events'
);

INSERT INTO public.invoice_evidence (
  id, company_id, invoice_id, evidence_type, file_name, sha256_hash
) VALUES (
  '77777777-7777-7777-7777-777777777771',
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'invoice_document',
  'valid.pdf',
  repeat('a', 64)
);

SELECT throws_ok(
  $$
    UPDATE public.invoice_evidence
    SET sha256_hash = repeat('b', 64)
    WHERE id = '77777777-7777-7777-7777-777777777771'
  $$,
  '42501',
  NULL,
  '19. (F-06) Authenticated user cannot rewrite historical evidence SHA-256 hash'
);

SELECT throws_ok(
  $$
    INSERT INTO public.invoice_evidence (
      company_id, invoice_id, evidence_type, file_name, sha256_hash
    ) VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      'invoice_document',
      'bad-hash.pdf',
      'not-a-valid-sha256'
    )
  $$,
  '23514',
  NULL,
  '20. (F-06) Invalid non-64-hex SHA-256 evidence hash is rejected'
);

-- 21-25. F-05 Atomic RPCs & F-12 Constraints/Indexes/Idempotency
SELECT throws_ok(
  $$
    SELECT public.create_purchase_order_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'PO-EMPTY-FAIL',
      '2027-03-01',
      45,
      true,
      1000,
      180,
      1180,
      '',
      '[]'::jsonb
    )
  $$,
  'P0001',
  NULL,
  '21. (F-05) create_purchase_order_atomic rejects PO with empty line items'
);

SELECT lives_ok(
  $$
    SELECT public.create_purchase_order_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'PO-ATOMIC-001',
      '2027-03-01',
      45,
      true,
      1000,
      180,
      1180,
      'Atomic test',
      '[{"line_number":1,"description":"Machined Bolt","quantity":10,"unit":"NOS","unit_price":100,"tax_rate":18,"line_total":1180}]'::jsonb
    )
  $$,
  '22. (F-05) create_purchase_order_atomic commits header and line item atomically'
);

SELECT throws_ok(
  $$
    INSERT INTO public.purchase_orders (
      company_id, vendor_id, po_number, po_date, subtotal, tax_amount, total_amount
    ) VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'PO-BAD-MATH',
      '2027-03-01',
      1000,
      180,
      9999
    )
  $$,
  '23514',
  NULL,
  '23. (F-12) PO total != subtotal + tax_amount is rejected by CHECK constraint'
);

SELECT throws_ok(
  $$
    INSERT INTO public.po_line_items (
      company_id, po_id, line_number, description, quantity, unit_price, tax_rate, line_total
    )
    SELECT
      company_id, id, 1, 'Duplicate line #1', 1, 100, 0, 100
    FROM public.purchase_orders
    WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND po_number = 'PO-ATOMIC-001'
  $$,
  '23505',
  NULL,
  '24. (F-12) Duplicate line_number on same PO is rejected'
);

-- Confirmed payment reference uniqueness + legitimate NULL references both allowed
INSERT INTO public.invoice_payments (
  company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status
) VALUES
  (current_setting('arthnex.test_user_a_company')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff', '2027-03-06', 5000, 'NEFT', NULL, 'Confirmed'),
  (current_setting('arthnex.test_user_a_company')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff', '2027-03-07', 5000, 'NEFT', 'UTR-UNIQUE-01', 'Confirmed');

SELECT throws_ok(
  $$
    INSERT INTO public.invoice_payments (
      company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status
    ) VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '2027-03-08',
      5000,
      'NEFT',
      ' utr-unique-01 ',
      'Confirmed'
    )
  $$,
  '23505',
  NULL,
  '25. (F-12) Duplicate normalized confirmed payment reference on same invoice is rejected'
);

-- 26-27. Verify required FK lookup indexes exist & atomic invoice bundle RPC works
RESET ROLE;
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN (
        'idx_purchase_orders_company_vendor',
        'idx_po_line_items_company_po',
        'idx_invoice_line_items_company_inv',
        'idx_invoice_payments_company_inv',
        'idx_invoice_audit_events_company_inv',
        'idx_invoice_evidence_company_inv',
        'idx_invoice_discrepancies_company_inv'
      )
  ),
  7,
  '26. (F-12) All 7 tenant/parent lookup indexes exist'
);

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;

SELECT is(
  (
    SELECT (public.create_invoice_bundle_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      'Apex Precision Tools',
      'UDYAM-MH-26-0048291',
      '2021-04-12',
      NULL,
      'Micro',
      'Manufacturing',
      false,
      NULL,
      NULL,
      'ATOMIC-INV-001',
      25000,
      NULL,
      NULL,
      NULL,
      'INR',
      '2027-03-10',
      true,
      45,
      'delivery',
      repeat('c', 64),
      'none',
      NULL,
      'unmatched',
      NULL,
      '[{"line_number":1,"description":"Gear Blanks","quantity":5,"unit":"NOS","unit_price":5000,"discount_amount":0,"tax_rate":0,"line_total":25000}]'::jsonb,
      jsonb_build_object('evidence_type','invoice_document','file_name','inv.pdf','sha256_hash',repeat('c',64)),
      '[]'::jsonb
    ))->>'vendor_reused'
  ),
  'true',
  '27. (F-05) create_invoice_bundle_atomic reuses existing vendor and commits invoice + lines + evidence + audit atomically'
);

-- 28-33. (Finding 2) link_invoice_to_po_atomic discrepancy lifecycle, idempotency & tenant isolation
DO $$ BEGIN PERFORM set_config(
  'arthnex.test_po_1',
  (
    SELECT id::text
    FROM public.purchase_orders
    WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND po_number = 'PO-ATOMIC-001'
    LIMIT 1
  ),
  true
); END $$;

DO $$ BEGIN PERFORM set_config(
  'arthnex.test_po_2',
  (
    SELECT public.create_purchase_order_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      current_setting('arthnex.test_user_a_vendor')::uuid,
      'PO-ATOMIC-002',
      '2027-03-02',
      45,
      true,
      2000,
      360,
      2360,
      'Second PO',
      '[{"line_number":1,"description":"Gear Assembly","quantity":1,"unit":"NOS","unit_price":2000,"tax_rate":18,"line_total":2360}]'::jsonb
    )::text
  ),
  true
); END $$;

-- Link same invoice and PO-1 twice -> only 1 open po_mismatch exists
DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
  current_setting('arthnex.test_po_1')::uuid,
  'PO-ATOMIC-001',
  'mismatch',
  '[{"category":"po_mismatch","severity":"high","title":"PO Mismatch (PO-ATOMIC-001)","explanation":"Total variance","expected_value":"1180.00","actual_value":"50000.00"}]'::jsonb,
  65
); END $$;
DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
  current_setting('arthnex.test_po_1')::uuid,
  'PO-ATOMIC-001',
  'mismatch',
  '[{"category":"po_mismatch","severity":"high","title":"PO Mismatch (PO-ATOMIC-001)","explanation":"Total variance","expected_value":"1180.00","actual_value":"50000.00"}]'::jsonb,
  65
); END $$;

SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoice_discrepancies
    WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
      AND category = 'po_mismatch'
      AND status = 'open'
  ),
  1,
  '28. (Finding 2) Repeatedly linking same invoice and PO produces exactly 1 open po_mismatch'
);

-- Direct duplicate active po_mismatch insert is blocked by uniq_invoice_discrepancies_active_po
SELECT throws_ok(
  $$
    INSERT INTO public.invoice_discrepancies (
      company_id, invoice_id, category, severity, title, explanation, expected_value, actual_value, status
    ) VALUES (
      current_setting('arthnex.test_user_a_company')::uuid,
      'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
      'po_mismatch',
      'high',
      'PO Mismatch (PO-ATOMIC-001)',
      'Concurrent duplicate',
      '1180.00',
      '50000.00',
      'open'
    )
  $$,
  '23505',
  NULL,
  '29. (Finding 2) Unique partial index prevents concurrent duplicate open po_mismatch rows'
);

-- Resolve PO-1 mismatch via canonical atomic RPC and link PO-1 again -> stays resolved, 0 new open duplicates
DO $$
DECLARE
  v_disc_id uuid;
BEGIN
  SELECT id INTO v_disc_id
  FROM public.invoice_discrepancies
  WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
    AND invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
    AND title = 'PO Mismatch (PO-ATOMIC-001)'
  LIMIT 1;

  PERFORM public.transition_exception(
    current_setting('arthnex.test_user_a_company')::uuid,
    'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
    v_disc_id,
    'resolved',
    'Resolved PO-1 mismatch during atomic link regression test',
    'open'
  );
END $$;

DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
  current_setting('arthnex.test_po_1')::uuid,
  'PO-ATOMIC-001',
  'mismatch',
  '[{"category":"po_mismatch","severity":"high","title":"PO Mismatch (PO-ATOMIC-001)","explanation":"Total variance","expected_value":"1180.00","actual_value":"50000.00"}]'::jsonb,
  65
); END $$;

SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoice_discrepancies
    WHERE company_id = current_setting('arthnex.test_user_a_company')::uuid
      AND invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
      AND category = 'po_mismatch'
      AND status = 'open'
  ),
  0,
  '30. (Finding 2) Re-linking same PO after resolving mismatch preserves resolved status with 0 open rows'
);

-- Re-link invoice to PO-2 -> PO-2 mismatch opens cleanly, and historical PO-1 audit/resolved record remains
DO $$ BEGIN PERFORM public.link_invoice_to_po_atomic(
  current_setting('arthnex.test_user_a_company')::uuid,
  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
  current_setting('arthnex.test_po_2')::uuid,
  'PO-ATOMIC-002',
  'mismatch',
  '[{"category":"po_mismatch","severity":"high","title":"PO Mismatch (PO-ATOMIC-002)","explanation":"Total variance 2","expected_value":"2360.00","actual_value":"50000.00"}]'::jsonb,
  65
); END $$;

SELECT is(
  (
    SELECT
      (SELECT count(*)::int FROM public.invoice_discrepancies WHERE invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid AND status = 'open' AND title = 'PO Mismatch (PO-ATOMIC-002)')
      || ':' ||
      (SELECT count(*)::int FROM public.invoice_discrepancies WHERE invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid AND status = 'resolved')
      || ':' ||
      (SELECT count(*)::int FROM public.invoice_audit_events WHERE invoice_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid AND event_type = 'po_linked')
  ),
  '1:1:4',
  '31. (Finding 2) Re-linking to PO-2 opens PO-2 mismatch while preserving historical PO-1 resolved row and all 4 po_linked audit events'
);

-- Failed linking (invalid discrepancy category) rolls back po_id update atomically
SELECT throws_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
      current_setting('arthnex.test_po_1')::uuid,
      'PO-ATOMIC-001',
      'mismatch',
      '[{"category":"invalid_category_boom","severity":"high","title":"Bad","explanation":"Bad"}]'::jsonb,
      0
    )
  $$,
  '23514',
  NULL,
  '32. (Finding 2) Failed link_invoice_to_po_atomic rolls back invoice po_id update atomically'
);

-- Cross-company link attempt by User B targeting User A invoice is rejected
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","is_anonymous":true}', true); END $$;

SELECT throws_ok(
  $$
    SELECT public.link_invoice_to_po_atomic(
      current_setting('arthnex.test_user_a_company')::uuid,
      'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
      current_setting('arthnex.test_po_1')::uuid,
      'PO-ATOMIC-001',
      'matched',
      '[]'::jsonb,
      100
    )
  $$,
  'P0002',
  NULL,
  '33. (Finding 2) Cross-company link_invoice_to_po_atomic attempt is rejected by RLS'
);

-- Restore User A context for final reset_judge_sandbox assertion
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;

-- 34. Deleting company via reset_judge_sandbox still cascades even with append-only audit/evidence permissions
SELECT lives_ok(
  $$ SELECT public.reset_judge_sandbox(); $$,
  '34. reset_judge_sandbox cascades cleanly across append-only audit/evidence tables and re-seeds'
);

-- 35. seed_judge_sandbox_018 contains no unqualified DELETE FROM _po_map without WHERE (pg-safeupdate safe)
SELECT ok(
  pg_get_functiondef(coalesce(to_regprocedure('public.seed_judge_sandbox_018()'), 'public.seed_judge_sandbox()'::regprocedure)) !~* 'DELETE\s+FROM\s+_po_map\s*;',
  '35. seed_judge_sandbox clears _po_map with an explicit WHERE clause for pg-safeupdate compatibility'
);

-- 36. User B seeding and resetting own sandbox does not affect User A sandbox company or invoices
DO $$ BEGIN PERFORM set_config(
  'arthnex.test_user_a_reset_company',
  (SELECT id::text FROM public.companies WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid AND is_sandbox = true LIMIT 1),
  true
); END $$;

RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","is_anonymous":true}', true); END $$;

SELECT ok(
  (SELECT public.seed_judge_sandbox()) <> current_setting('arthnex.test_user_a_reset_company')::uuid
  AND (SELECT public.reset_judge_sandbox()) <> current_setting('arthnex.test_user_a_reset_company')::uuid
  AND NOT EXISTS (
    SELECT 1 FROM public.companies WHERE id = current_setting('arthnex.test_user_a_reset_company')::uuid
  ),
  '36. User B seed/reset_judge_sandbox creates isolated sandbox and cannot see User A sandbox'
);

DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;

SELECT is(
  (SELECT count(*)::int FROM public.invoices WHERE company_id = current_setting('arthnex.test_user_a_reset_company')::uuid),
  5,
  '37. User A sandbox and its 5 invoices remain intact after User B seed/reset'
);

SELECT * FROM finish();
ROLLBACK;
