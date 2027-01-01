-- Security Remediation Round 2 (AUD-H-02): Verified Email Enforcement pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..017.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(6);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    '66666666-6666-4666-8666-666666666601',
    'authenticated', 'authenticated', 'unconfirmed@example.test', 'not-used',
    NULL, '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '66666666-6666-4666-8666-666666666602',
    'authenticated', 'authenticated', 'confirmed@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '66666666-6666-4666-8666-666666666603',
    'authenticated', 'authenticated', 'anon-demo@example.test', 'not-used',
    NULL, '{}'::jsonb, '{}'::jsonb, now(), now(), true
  )
ON CONFLICT (id) DO NOTHING;

-- 1. Unconfirmed non-anonymous user is rejected by provision_user_workspace
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666601', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666601","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Unverified Co') $$,
  '42501',
  NULL,
  '1. Unconfirmed email user cannot provision a production workspace'
);

-- 2. Confirm no company row was created for unconfirmed user
SELECT is(
  (SELECT count(*)::int FROM public.companies WHERE owner_id = '66666666-6666-4666-8666-666666666601'::uuid),
  0,
  '2. Zero companies created for unconfirmed user'
);

-- 3. Anonymous demo user still rejected by provision_user_workspace
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666603', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666603","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$ SELECT public.provision_user_workspace('Anon Attempt Co') $$,
  '42501',
  NULL,
  '3. Anonymous demo user cannot provision a production workspace'
);

-- 4. Anonymous demo user can still initialize an isolated synthetic sandbox via seed_judge_sandbox()
DO $$ BEGIN PERFORM set_config('m17.demo_ws', public.seed_judge_sandbox()::text, true); END $$;
SELECT is(
  (SELECT is_sandbox FROM public.companies WHERE id = current_setting('m17.demo_ws')::uuid),
  true,
  '4. Anonymous demo user initializes isolated is_sandbox = true workspace'
);

-- 5. Email-confirmed non-anonymous user provisions clean production workspace
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666602', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666602","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m17.prod_ws', public.provision_user_workspace('Confirmed Precision Pvt Ltd')::text, true); END $$;
SELECT is(
  (
    SELECT (
      is_sandbox = false
      AND owner_id = '66666666-6666-4666-8666-666666666602'::uuid
      AND name = 'Confirmed Precision Pvt Ltd'
    )
    FROM public.companies
    WHERE id = current_setting('m17.prod_ws')::uuid
  ),
  true,
  '5. Email-confirmed user provisions clean is_sandbox = false workspace'
);

-- 6. Confirmed user cannot read anonymous demo workspace
SELECT is(
  (SELECT count(*)::int FROM public.companies WHERE id = current_setting('m17.demo_ws')::uuid),
  0,
  '6. Confirmed user cannot read anonymous demo workspace'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
