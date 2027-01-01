-- Final Hardening M-01: Discrepancy Status Write Guard pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..009.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(14);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '55555555-5555-4555-8555-00000000000a',
    'authenticated', 'authenticated', 'm01-user-a@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '66666666-6666-4666-8666-00000000000b',
    'authenticated', 'authenticated', 'm01-user-b@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES
  ('c5555555-0000-4000-8000-000000000001', '55555555-5555-4555-8555-00000000000a', true, 'M01 Co A'),
  ('c6666666-0000-4000-8000-000000000002', '66666666-6666-4666-8666-00000000000b', true, 'M01 Co B');

INSERT INTO public.vendors (id, company_id, name, enterprise_tier, activity_type)
VALUES
  ('d5555555-0000-4000-8000-000000000011', 'c5555555-0000-4000-8000-000000000001', 'M01 Vendor A', 'Micro', 'Manufacturing');

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days)
VALUES
  ('e5555555-0000-4000-8000-000000000051', 'c5555555-0000-4000-8000-000000000001', 'd5555555-0000-4000-8000-000000000011', 'M01-INV-1', 100000, '2027-02-10', true, 45);

INSERT INTO public.invoice_discrepancies (id, company_id, invoice_id, category, severity, title, explanation, status)
VALUES
  ('f5555555-0000-4000-8000-000000000081', 'c5555555-0000-4000-8000-000000000001', 'e5555555-0000-4000-8000-000000000051', 'math_error', 'high', 'Tax mismatch', 'Original explanation', 'open');

-- Test as authenticated User A
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '55555555-5555-4555-8555-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"55555555-5555-4555-8555-00000000000a","role":"authenticated","is_anonymous":true}', true); END $$;

-- 1. Direct authenticated status UPDATE is rejected (column privilege + trigger)
SELECT throws_ok(
  $$ UPDATE public.invoice_discrepancies SET status = 'resolved' WHERE id = 'f5555555-0000-4000-8000-000000000081' $$,
  '42501', NULL,
  '1. Direct authenticated UPDATE on status is rejected'
);

-- 2. Direct authenticated resolved_at UPDATE is rejected
SELECT throws_ok(
  $$ UPDATE public.invoice_discrepancies SET resolved_at = now() WHERE id = 'f5555555-0000-4000-8000-000000000081' $$,
  '42501', NULL,
  '2. Direct authenticated UPDATE on resolved_at is rejected'
);

-- 3. Ordinary explanation update remains allowed
SELECT lives_ok(
  $$ UPDATE public.invoice_discrepancies SET explanation = 'Updated explanation note' WHERE id = 'f5555555-0000-4000-8000-000000000081' $$,
  '3. Ordinary explanation UPDATE remains allowed'
);

-- 4. Forging discrepancy status audit event directly is blocked
SELECT throws_ok(
  $$ INSERT INTO public.invoice_audit_events (company_id, invoice_id, event_type, actor_type, summary) VALUES ('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','discrepancy_resolved','user','forged') $$,
  '42501', NULL,
  '4. Direct insertion of forged discrepancy_resolved audit event is rejected'
);

-- 5. Short reason rejected
SELECT throws_ok(
  $$ SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','resolved','short','open') $$,
  'P0001', NULL,
  '5. Reason shorter than 8 characters is rejected'
);

-- 6. NULL/missing reason rejected
SELECT throws_ok(
  $$ SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','resolved',NULL,'open') $$,
  'P0001', NULL,
  '6. NULL reason is rejected'
);

-- 7. Valid RPC resolution succeeds and writes audit event atomically
SELECT lives_ok(
  $$ SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','resolved','Credit note verified by finance team','open') $$,
  '7. Valid RPC resolution with >= 8 char reason succeeds'
);

-- 8. Invalid transition resolved -> dismissed rejected
SELECT throws_ok(
  $$ SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','dismissed','Attempting illegal transition','resolved') $$,
  '22023', NULL,
  '8. Invalid transition resolved -> dismissed is rejected'
);

-- 9. Audit event exists with actorUserId matching caller
SELECT is(
  (SELECT count(*)::int FROM public.invoice_audit_events WHERE invoice_id = 'e5555555-0000-4000-8000-000000000051' AND event_type = 'discrepancy_resolved' AND details->>'actorUserId' = '55555555-5555-4555-8555-00000000000a'),
  1,
  '9. Atomic audit event records actorUserId and discrepancy_resolved'
);

-- 10. Existing valid read still works
SELECT is(
  (SELECT status FROM public.invoice_discrepancies WHERE id = 'f5555555-0000-4000-8000-000000000081'),
  'resolved',
  '10. Valid discrepancy SELECT returns resolved status'
);

-- 11. Cross-tenant User B cannot call RPC on User A discrepancy
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-00000000000b', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-00000000000b","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','open','Cross-tenant unauthorized reopen','resolved') $$,
  '42501', NULL,
  '11. Cross-tenant User B cannot transition User A discrepancy'
);

-- 12. Security check: transition_exception is authenticated-executable SECURITY DEFINER with empty search_path, while inner resolve_invoice_discrepancy_atomic is revoked from authenticated/anon/PUBLIC
RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'resolve_invoice_discrepancy_atomic'
     AND p.prosecdef = true AND 'search_path=""' = ANY(p.proconfig)
     AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
     AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  + (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'transition_exception'
     AND p.prosecdef = true AND 'search_path=""' = ANY(p.proconfig)
     AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
     AND has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  2,
  '12. transition_exception and inner RPC enforce SECURITY DEFINER, empty search_path, and least-privilege grants'
);

-- 13. Security check: authenticated has NO column UPDATE on status
SELECT is(
  has_column_privilege('authenticated', 'public.invoice_discrepancies', 'status', 'UPDATE'),
  false,
  '13. Authenticated role lacks UPDATE privilege on invoice_discrepancies.status'
);

-- 14. Atomicity check: if audit insert raises inside the RPC subtransaction, status stays unchanged.
-- Do NOT wrap throws_ok() inside a rolled-back SAVEPOINT, which would erase pgTAP's recorded result!
CREATE OR REPLACE FUNCTION public._tmp_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN RAISE EXCEPTION 'simulated audit failure' USING ERRCODE = 'P0099'; END; $fn$;
CREATE TRIGGER _trg_tmp_fail_audit BEFORE INSERT ON public.invoice_audit_events FOR EACH ROW EXECUTE FUNCTION public._tmp_fail_audit();

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '55555555-5555-4555-8555-00000000000a', true);
    SELECT set_config('request.jwt.claims', '{"sub":"55555555-5555-4555-8555-00000000000a","role":"authenticated","is_anonymous":true}', true);
    SELECT public.transition_exception('c5555555-0000-4000-8000-000000000001','e5555555-0000-4000-8000-000000000051','f5555555-0000-4000-8000-000000000081','open','Reopening to verify audit rollback','resolved');
  $$,
  'P0099', NULL,
  '14. Failed audit insertion rolls back discrepancy status transition'
);

DROP TRIGGER _trg_tmp_fail_audit ON public.invoice_audit_events;
DROP FUNCTION public._tmp_fail_audit();

SELECT * FROM finish();
ROLLBACK;
