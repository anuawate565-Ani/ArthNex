-- Phase 3: Discrepancy Resolution Audit & History Guard pgTAP Suite (BUG-19)
-- Execute ONLY against an isolated disposable DB after migrations 001..008.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(10);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '33333333-3333-4333-8333-00000000000a',
    'authenticated', 'authenticated', 'p3-user-a@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '44444444-4444-4444-8444-00000000000b',
    'authenticated', 'authenticated', 'p3-user-b@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES
  ('c3333333-0000-4000-8000-000000000001', '33333333-3333-4333-8333-00000000000a', true, 'P3 Co A'),
  ('c4444444-0000-4000-8000-000000000002', '44444444-4444-4444-8444-00000000000b', true, 'P3 Co B');

INSERT INTO public.vendors (id, company_id, name, enterprise_tier, activity_type)
VALUES
  ('d3333333-0000-4000-8000-000000000011', 'c3333333-0000-4000-8000-000000000001', 'P3 Vendor A', 'Micro', 'Manufacturing');

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days)
VALUES
  ('e3333333-0000-4000-8000-000000000051', 'c3333333-0000-4000-8000-000000000001', 'd3333333-0000-4000-8000-000000000011', 'P3-INV-1', 100000, '2027-02-10', true, 45),
  ('e3333333-0000-4000-8000-000000000052', 'c3333333-0000-4000-8000-000000000001', 'd3333333-0000-4000-8000-000000000011', 'P3-INV-2', 100000, '2027-02-10', true, 45);

INSERT INTO public.invoice_discrepancies (id, company_id, invoice_id, category, severity, title, explanation, status)
VALUES
  ('f3333333-0000-4000-8000-000000000081', 'c3333333-0000-4000-8000-000000000001', 'e3333333-0000-4000-8000-000000000051', 'math_error', 'high', 'Tax mismatch', 'Explain', 'open');

INSERT INTO public.invoice_evidence (id, company_id, invoice_id, evidence_type, file_name, notes)
VALUES
  ('f3333333-0000-4000-8000-000000000091', 'c3333333-0000-4000-8000-000000000001', 'e3333333-0000-4000-8000-000000000051', 'invoice_document', 'revised.pdf', 'Credit note attached');

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '33333333-3333-4333-8333-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;

-- 1. Direct DELETE of discrepancy history is blocked (42501 privilege deny under 009 or P0001 trigger under 008)
SELECT throws_ok(
  $$ DELETE FROM public.invoice_discrepancies WHERE id = 'f3333333-0000-4000-8000-000000000081' $$,
  CASE WHEN has_table_privilege('authenticated', 'public.invoice_discrepancies', 'DELETE') THEN 'P0001' ELSE '42501' END,
  NULL,
  '1. Direct DELETE of discrepancy history is rejected'
);

-- 2. Reassigning discrepancy invoice_id is blocked (42501 column revoke under 009 or P0001 trigger under 008)
SELECT throws_ok(
  $$ UPDATE public.invoice_discrepancies SET invoice_id = 'e3333333-0000-4000-8000-000000000052' WHERE id = 'f3333333-0000-4000-8000-000000000081' $$,
  CASE WHEN has_column_privilege('authenticated', 'public.invoice_discrepancies', 'invoice_id', 'UPDATE') THEN 'P0001' ELSE '42501' END,
  NULL,
  '2. Reassigning discrepancy invoice_id is rejected'
);

-- 3. Transferring discrepancy company_id is blocked
SELECT throws_ok(
  $$ UPDATE public.invoice_discrepancies SET company_id = 'c4444444-0000-4000-8000-000000000002' WHERE id = 'f3333333-0000-4000-8000-000000000081' $$,
  '42501', NULL,
  '3. Transferring discrepancy company_id across tenants is rejected'
);

-- 4. Short/empty reason rejected by transition_exception (019 wrapper over resolve_invoice_discrepancy_atomic)
SELECT throws_ok(
  $$ SELECT public.transition_exception('c3333333-0000-4000-8000-000000000001','e3333333-0000-4000-8000-000000000051','f3333333-0000-4000-8000-000000000081','resolved','ok','open') $$,
  'P0001', NULL,
  '4. Resolving discrepancy with < 8 char reason is rejected'
);

-- 5. Valid atomic resolution with reason + evidence succeeds and records audit event
SELECT lives_ok(
  $$ SELECT public.transition_exception('c3333333-0000-4000-8000-000000000001','e3333333-0000-4000-8000-000000000051','f3333333-0000-4000-8000-000000000081','resolved','Credit note received and verified','open','f3333333-0000-4000-8000-000000000091') $$,
  '5. Atomic resolution with meaningful reason and evidence succeeds'
);

-- 6. Audit event persisted with exact event_type and reason
SELECT is(
  (SELECT count(*)::int FROM public.invoice_audit_events WHERE invoice_id = 'e3333333-0000-4000-8000-000000000051' AND event_type = 'discrepancy_resolved' AND details->>'evidenceId' = 'f3333333-0000-4000-8000-000000000091'),
  1,
  '6. Discrepancy resolution writes immutable audit event with evidenceId'
);

-- 7. Cross-tenant resolution by User B is rejected
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '44444444-4444-4444-8444-00000000000b', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-00000000000b","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.transition_exception('c3333333-0000-4000-8000-000000000001','e3333333-0000-4000-8000-000000000051','f3333333-0000-4000-8000-000000000081','dismissed','Unauthorized cross-tenant dismissal','resolved') $$,
  '42501', NULL,
  '7. Cross-tenant user cannot resolve User A discrepancy'
);

-- 8–10. Function security checks (empty search_path, expected security mode, least-privilege grants)
RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN ('guard_discrepancy_integrity','resolve_invoice_discrepancy_atomic')
     AND 'search_path=""' = ANY(p.proconfig)
     AND (
       (p.proname = 'guard_discrepancy_integrity' AND p.prosecdef = false)
       OR (p.proname = 'resolve_invoice_discrepancy_atomic')
     )),
  2,
  '8. Migration 008/009 functions enforce empty search_path (trigger INVOKER; RPC checked in 009 suite)'
);

SELECT is(
  (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname IN ('guard_discrepancy_integrity','resolve_invoice_discrepancy_atomic') AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('public', p.oid, 'EXECUTE'))),
  0,
  '9. Zero PUBLIC or anon EXECUTE grants on migration 008 functions'
);

SELECT is(
  has_function_privilege('authenticated', 'public.guard_discrepancy_integrity()'::regprocedure, 'EXECUTE'),
  false,
  '10. Authenticated role cannot directly invoke guard_discrepancy_integrity trigger function'
);

SELECT * FROM finish();
ROLLBACK;
