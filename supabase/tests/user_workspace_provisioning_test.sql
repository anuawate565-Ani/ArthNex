-- Master Finalization (Migration 016): User Workspace Provisioning & Tenant Isolation pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..016.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(12);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '77777777-7777-4777-8777-77777777770a',
    'authenticated', 'authenticated', 'user-alpha@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '77777777-7777-4777-8777-77777777770b',
    'authenticated', 'authenticated', 'user-beta@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '77777777-7777-4777-8777-77777777770c',
    'authenticated', 'authenticated', 'anon-probe@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

-- 1. anon role cannot execute provision_user_workspace
SET LOCAL ROLE anon;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Anon Attempt Ltd') $$,
  '42501',
  NULL,
  '1. anon cannot execute provision_user_workspace'
);

-- 2. Anonymous authenticated session (is_anonymous = true) is rejected
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-77777777770c', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-77777777770c","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Anon Escalate Co') $$,
  '42501',
  NULL,
  '2. Anonymous authenticated user is rejected by provision_user_workspace'
);

-- 3. Authenticated session missing is_anonymous claim is rejected (fail-closed)
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-77777777770a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-77777777770a","role":"authenticated"}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Missing Claim Co') $$,
  '42501',
  NULL,
  '3. Missing is_anonymous claim fails closed'
);

-- 4. Invalid company name (too short / blank) rejected
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-77777777770a","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace(' ') $$,
  '22023',
  NULL,
  '4. Blank company name is rejected'
);

-- 5. Reserved demo label rejected
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Fake Co (Judge Sandbox)') $$,
  '22023',
  NULL,
  '5. Reserved demo label in company name is rejected'
);

-- 6. Valid non-anonymous user provisions clean isolated workspace (is_sandbox = false, 0 invoices)
DO $$ BEGIN PERFORM set_config('m16.ws_a', public.provision_user_workspace('Alpha Precision Pvt Ltd')::text, true); END $$;
SELECT is(
  (
    SELECT (
      c.owner_id = '77777777-7777-4777-8777-77777777770a'::uuid
      AND c.is_sandbox = false
      AND c.name = 'Alpha Precision Pvt Ltd'
      AND c.id <> '00000000-0000-0000-0000-000000000001'::uuid
      AND (SELECT count(*)::int FROM public.invoices i WHERE i.company_id = c.id) = 0
      AND (SELECT count(*)::int FROM public.vendors v WHERE v.company_id = c.id) = 0
    )
    FROM public.companies c
    WHERE c.id = current_setting('m16.ws_a')::uuid
  ),
  true,
  '6. Verified user receives clean isolated is_sandbox = false workspace with zero demo rows'
);

-- 7. Re-calling provision_user_workspace is idempotent (same company ID returned)
SELECT is(
  public.provision_user_workspace('Different Name Attempt')::text,
  current_setting('m16.ws_a'),
  '7. Re-calling provision_user_workspace returns existing workspace idempotently'
);

-- 8. Direct INSERT into public.companies remains blocked (003 policy intact)
SELECT throws_ok(
  $$ INSERT INTO public.companies (owner_id, is_sandbox, name)
     VALUES ('77777777-7777-4777-8777-77777777770a', false, 'Bypass Co') $$,
  '42501',
  NULL,
  '8. Direct INSERT into public.companies remains blocked by RLS'
);

-- 9. User B provisions own workspace and cannot read User A workspace
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-77777777770b', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-77777777770b","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m16.ws_b', public.provision_user_workspace('Beta Castings LLP')::text, true); END $$;
SELECT is(
  (SELECT count(*)::int FROM public.companies WHERE id = current_setting('m16.ws_a')::uuid),
  0,
  '9. User B gets 0 rows querying User A workspace'
);

-- 10. User B cannot insert an invoice into User A workspace or public demo template
SELECT throws_ok(
  $$ INSERT INTO public.vendors (company_id, name, udyam_number, enterprise_tier, activity_type)
     VALUES (current_setting('m16.ws_a')::uuid, 'Injected Vendor', 'UDYAM-MH-26-0000001', 'Micro', 'Manufacturing') $$,
  '42501',
  NULL,
  '10. User B cannot insert vendor into User A workspace'
);

SELECT throws_ok(
  $$ INSERT INTO public.vendors (company_id, name, udyam_number, enterprise_tier, activity_type)
     VALUES ('00000000-0000-0000-0000-000000000001'::uuid, 'Demo Hijack', 'UDYAM-MH-26-0000002', 'Micro', 'Manufacturing') $$,
  '42501',
  NULL,
  '11. Normal authenticated user cannot mutate the Judge Demo template company'
);

-- 12. Resetting judge sandbox for User A preserves User A production workspace
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-77777777770a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-77777777770a","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM public.seed_judge_sandbox(); END $$;
DO $$ BEGIN PERFORM public.reset_judge_sandbox(); END $$;
SELECT is(
  (SELECT count(*)::int FROM public.companies WHERE id = current_setting('m16.ws_a')::uuid AND is_sandbox = false),
  1,
  '12. reset_judge_sandbox() leaves User A production workspace untouched'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
