-- Migration 019 (Decision Support) pgTAP Regression Suite
-- Execute ONLY against an isolated disposable PostgreSQL DB after migrations 001..019.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(16);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '99999999-9999-4999-8999-000000000001',
    'authenticated', 'authenticated', 'm19-reg@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '99999999-9999-4999-8999-000000000002',
    'authenticated', 'authenticated', 'm19-other@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '99999999-9999-4999-8999-000000000003',
    'authenticated', 'authenticated', NULL, 'not-used',
    NULL, '{}'::jsonb, '{}'::jsonb, now(), now(), true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '99999999-9999-4999-8999-000000000004',
    'authenticated', 'authenticated', 'm19-unv@example.test', 'not-used',
    NULL, '{}'::jsonb, '{}'::jsonb, now(), now(), false
  )
ON CONFLICT (id) DO NOTHING;

-- 1. Verified registered owner provisions empty private workspace
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000001', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000001","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m19.ws1', public.provision_user_workspace('M19 Precision Ltd')::text, true); END $$;
SELECT is(public.workspace_permitted(current_setting('m19.ws1')::uuid), true, '1. Verified owner permitted on own workspace');

-- 2. Malformed / missing is_anonymous claim fails closed in workspace_permitted
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000001","role":"authenticated","is_anonymous":"false"}', true); END $$;
SELECT is(public.workspace_permitted(current_setting('m19.ws1')::uuid), false, '2. String is_anonymous claim rejected by workspace_permitted');

-- 3. Public demo UUID rejected by workspace_permitted
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000001","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT is(public.workspace_permitted('00000000-0000-0000-0000-000000000001'::uuid), false, '3. Public demo UUID never passes workspace_permitted');

-- 4. cash_inputs constraints: valid opening cash + duplicate same-day opening rejected
SELECT lives_ok(
  $$ INSERT INTO public.cash_inputs (company_id, kind, effective_date, amount, collected, source)
     VALUES (current_setting('m19.ws1')::uuid, 'opening', '2026-01-01', 50000, 0, 'Bank statement') $$,
  '4. Inserts valid opening cash input'
);
SELECT throws_ok(
  $$ INSERT INTO public.cash_inputs (company_id, kind, effective_date, amount, collected, source)
     VALUES (current_setting('m19.ws1')::uuid, 'opening', '2026-01-01', 60000, 0, 'Duplicate') $$,
  '23505', NULL,
  '5. Duplicate opening cash for same workspace/day rejected'
);
SELECT throws_ok(
  $$ INSERT INTO public.cash_inputs (company_id, kind, effective_date, amount, collected, source)
     VALUES (current_setting('m19.ws1')::uuid, 'opening', '2026-01-02', 50000, 100, 'Bad collected') $$,
  '23514', NULL,
  '6. Opening cash with non-zero collected rejected'
);

-- 7. Seed vendor, PO (100 units), invoice, and test goods_receipts guard
DO $$ BEGIN PERFORM set_config(
  'm19.vendor',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m19.ws1')::uuid, 'M19 Vendor', 'UDYAM-MH-26-0099881', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M19-INV-1', 10000, 10000, 0, 0, 'INR', '2026-01-01'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched'
  )->>'vendor_id'),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm19.inv',
  (SELECT id::text FROM public.invoices WHERE company_id = current_setting('m19.ws1')::uuid AND invoice_number = 'M19-INV-1' LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm19.po',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m19.ws1')::uuid, current_setting('m19.vendor')::uuid, 'M19-PO-100', '2026-01-01'::date,
    30, true, 10000, 0, 10000, 'M19 PO',
    '[{"line_number":1,"description":"Ring","sku":"RING-100","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm19.po_line',
  (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m19.po')::uuid LIMIT 1),
  true
); END $$;

SELECT lives_ok(
  $$ INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
     VALUES (current_setting('m19.ws1')::uuid, current_setting('m19.po')::uuid, current_setting('m19.po_line')::uuid, 'GRN-1', '2026-01-02', 100, 80, 0) $$,
  '7. Records 80 accepted units on PO for 100'
);
SELECT throws_ok(
  $$ INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
     VALUES (current_setting('m19.ws1')::uuid, current_setting('m19.po')::uuid, current_setting('m19.po_line')::uuid, 'GRN-2', '2026-01-03', 30, 25, 0) $$,
  NULL, 'Accepted quantity exceeds order',
  '8. Rejects cumulative accepted units exceeding ordered quantity'
);
SELECT throws_ok(
  $$ INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
     VALUES (current_setting('m19.ws1')::uuid, current_setting('m19.po')::uuid, current_setting('m19.po_line')::uuid, 'GRN-BAD', '2026-01-03', 10, 6, 6) $$,
  '23514', NULL,
  '9. Rejects accepted + rejected > received'
);

-- 10. Idempotent record_confirmed_payment & conflict rejection
SELECT is(
  public.record_confirmed_payment(
    current_setting('m19.ws1')::uuid, current_setting('m19.inv')::uuid,
    'aaaaaaaa-1111-4111-8111-000000000001'::uuid, '2026-01-02'::date, 3000, 'NEFT', 'UTR-1', 'Partial'
  ),
  'aaaaaaaa-1111-4111-8111-000000000001'::uuid,
  '10. Records idempotent confirmed payment'
);
SELECT is(
  public.record_confirmed_payment(
    current_setting('m19.ws1')::uuid, current_setting('m19.inv')::uuid,
    'aaaaaaaa-1111-4111-8111-000000000001'::uuid, '2026-01-02'::date, 3000, 'NEFT', 'UTR-1', 'Partial'
  ),
  'aaaaaaaa-1111-4111-8111-000000000001'::uuid,
  '11. Repeat identical payment request returns same ID without double-posting'
);
SELECT throws_ok(
  $$ SELECT public.record_confirmed_payment(
       current_setting('m19.ws1')::uuid, current_setting('m19.inv')::uuid,
       'aaaaaaaa-1111-4111-8111-000000000001'::uuid, '2026-01-02'::date, 4000, 'NEFT', 'UTR-1', 'Changed'
     ) $$,
  '23505', NULL,
  '12. Reusing payment request ID with altered payload raises conflict'
);

-- 13. workspace_audit captures events and denies direct client writes
SELECT ok(
  (SELECT count(*)::int >= 3 FROM public.workspace_audit WHERE company_id = current_setting('m19.ws1')::uuid),
  '13. workspace_audit records consequential financial events'
);
SELECT throws_ok(
  $$ DELETE FROM public.workspace_audit WHERE company_id = current_setting('m19.ws1')::uuid $$,
  '42501', NULL,
  '14. Direct DELETE from workspace_audit denied to authenticated role'
);

-- 15. Other user cannot read ws1 cash_inputs / goods_receipts / workspace_audit
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000002', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000002","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT is(
  (SELECT count(*)::int FROM public.workspace_audit WHERE company_id = current_setting('m19.ws1')::uuid)
  + (SELECT count(*)::int FROM public.cash_inputs WHERE company_id = current_setting('m19.ws1')::uuid)
  + (SELECT count(*)::int FROM public.goods_receipts WHERE company_id = current_setting('m19.ws1')::uuid),
  0,
  '15. Cross-tenant user sees 0 rows in ws1 audit, cash_inputs, and goods_receipts'
);

-- 16. service_role authorized_alert_recipient enforces verified non-sandbox owner match
RESET ROLE;
SELECT ok(
  public.authorized_alert_recipient(current_setting('m19.ws1')::uuid, 'm19-reg@example.test') IS TRUE
  AND public.authorized_alert_recipient(current_setting('m19.ws1')::uuid, 'attacker@example.test') IS FALSE
  AND public.authorized_alert_recipient('00000000-0000-0000-0000-000000000001'::uuid, 'm19-reg@example.test') IS FALSE,
  '16. authorized_alert_recipient allows only matching verified non-sandbox owner email'
);

SELECT * FROM finish();
ROLLBACK;
