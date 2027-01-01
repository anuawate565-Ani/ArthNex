-- Phase 3 + P0 Finding 1: pgTAP Security & Legal Integrity Test Suite (18 Assertions)
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(18);

-- Prepare synthetic test users in auth.users
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  (
    '00000000-0000-0000-0000-000000000000',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'authenticated',
    'authenticated',
    'user_a@example.test',
    'not-used',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now(),
    true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    'authenticated',
    'authenticated',
    'user_b@example.test',
    'not-used',
    now(),
    '{}'::jsonb,
    '{}'::jsonb,
    now(),
    now(),
    true
  )
ON CONFLICT (id) DO NOTHING;

-- Seed User A non-sandbox company (to verify reset_judge_sandbox preserves it)
INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES (
  'cccccccc-cccc-cccc-cccc-cccccccccccc',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  false,
  'User A Production Company'
)
ON CONFLICT (id) DO NOTHING;

-- Seed User A sandbox via RPC as User A
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
DO $$ BEGIN PERFORM public.seed_judge_sandbox(); END $$;

-- Assertion 1: anon cannot insert into invoices
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (
      company_id, vendor_id, invoice_number, amount, delivery_date
    ) VALUES (
      '00000000-0000-0000-0000-000000000001',
      '10000000-0000-0000-0000-000000000001',
      'ANON-FAIL-001',
      10000,
      '2027-03-01'
    )
  $$,
  '42501',
  NULL,
  '1. anon cannot insert into invoices'
);

-- Assertion 2: User A can read/write own sandbox company invoices
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT is(
  (
    SELECT count(*)::int
    FROM public.invoices i
    JOIN public.companies c ON c.id = i.company_id
    WHERE c.owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND c.is_sandbox = true
  ),
  5,
  '2. User A can read own 5 seeded sandbox invoices'
);

-- Assertion 3: User B gets 0 rows querying User A company
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT is(
  (
    SELECT count(*)::int
    FROM public.companies
    WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  ),
  0,
  '3. User B gets 0 rows querying User A company'
);

-- Assertion 4: Cross-company (company_id, vendor_id) composite FK insert is rejected (using owned sandbox company so RLS permits targeting the company and FK fires)
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.invoices (
      company_id, vendor_id, invoice_number, amount, delivery_date
    ) VALUES (
      (SELECT id FROM public.companies WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' AND is_sandbox = true LIMIT 1),
      '10000000-0000-0000-0000-000000000001',
      'CROSS-TENANT-FK-FAIL',
      50000,
      '2027-03-01'
    )
  $$,
  '23503',
  NULL,
  '4. Cross-company (company_id, vendor_id) FK insert is rejected'
);

-- Assertion 5: reset_judge_sandbox() deletes only User A is_sandbox = true and preserves is_sandbox = false
DO $$ BEGIN PERFORM public.reset_judge_sandbox(); END $$;
RESET ROLE;
SELECT is(
  (
    SELECT count(*)::int
    FROM public.companies
    WHERE id = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
      AND is_sandbox = false
  ),
  1,
  '5. reset_judge_sandbox() preserves non-sandbox company while resetting sandbox'
);
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;

-- Assertion 6: Net-90 written agreement caps final_statutory_payment_deadline at acceptance_date + 45
SELECT is(
  (
    SELECT (i.final_statutory_payment_deadline - i.acceptance_date)::int
    FROM public.invoices i
    JOIN public.companies c ON c.id = i.company_id
    WHERE c.owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND c.is_sandbox = true
      AND i.invoice_number = 'KAV-2027-0402'
  ),
  45,
  '6. Net-90 written agreement caps final_statutory_payment_deadline at acceptance_date + 45'
);

-- Assertion 7: Defect objection on delivery_date + 16 is rejected, and resolving valid objection recalculates deadline
SELECT throws_ok(
  $$
    INSERT INTO public.defect_objections (
      company_id, invoice_id, objection_date, reason
    )
    SELECT
      i.company_id,
      i.id,
      i.delivery_date + 16,
      'Late objection outside Sec. 2(b) 15-day window'
    FROM public.invoices i
    JOIN public.companies c ON c.id = i.company_id
    WHERE c.owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND c.is_sandbox = true
      AND i.invoice_number = 'APX-2027-0118'
  $$,
  'P0001',
  NULL,
  '7a. Defect objection on delivery_date + 16 is rejected'
);

UPDATE public.defect_objections d
SET resolved_date = '2027-03-23'
FROM public.companies c
WHERE d.company_id = c.id
  AND c.owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  AND c.is_sandbox = true;

-- Assertion 7b: Resolving valid objection recalculates acceptance_date and final_statutory_payment_deadline
SELECT is(
  (
    SELECT i.final_statutory_payment_deadline::text
    FROM public.invoices i
    JOIN public.companies c ON c.id = i.company_id
    WHERE c.owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND c.is_sandbox = true
      AND i.invoice_number = 'SHR-2027-0309'
  ),
  '2027-05-07',
  '7b. Resolving valid objection recalculates acceptance_date and final_statutory_payment_deadline'
);

-- Assertion 8: Verify SECURITY DEFINER sandbox RPCs are owned by a role with RLS bypass
RESET ROLE;
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public'
      AND p.proname IN ('seed_judge_sandbox', 'reset_judge_sandbox')
      AND p.prosecdef = true
      AND (r.rolsuper = true OR r.rolbypassrls = true)
  ),
  2,
  '8. Sandbox SECURITY DEFINER RPCs are owned by a role with superuser or BYPASSRLS privilege'
);

-- Assertion 9: Anonymous authenticated user cannot insert is_sandbox = false company directly
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.companies (owner_id, is_sandbox, name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false, 'Fake Prod Company')
  $$,
  '42501',
  NULL,
  '9. Anonymous authenticated user cannot insert is_sandbox = false company directly'
);

-- Assertion 10: Regular authenticated user (is_anonymous: false) cannot insert is_sandbox = false company directly
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.companies (owner_id, is_sandbox, name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false, 'Regular User Prod Company')
  $$,
  '42501',
  NULL,
  '10. Regular authenticated user (is_anonymous: false) cannot insert is_sandbox = false company directly'
);

-- Assertion 11: Authenticated user with missing is_anonymous claim cannot insert is_sandbox = false company directly
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}', true); END $$;
SELECT throws_ok(
  $$
    INSERT INTO public.companies (owner_id, is_sandbox, name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false, 'Missing Claim Prod Company')
  $$,
  '42501',
  NULL,
  '11. Authenticated user with missing is_anonymous claim cannot insert is_sandbox = false company directly'
);

-- Assertion 12: Authenticated user cannot insert is_sandbox = true company directly (must use seed_judge_sandbox)
SELECT throws_ok(
  $$
    INSERT INTO public.companies (owner_id, is_sandbox, name)
    VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true, 'Direct Sandbox Insert')
  $$,
  '42501',
  NULL,
  '12. Authenticated user cannot insert is_sandbox = true company directly'
);

-- Assertion 13: Authenticated user cannot flip is_sandbox from true to false via UPDATE
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT throws_ok(
  $$
    UPDATE public.companies
    SET is_sandbox = false
    WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND is_sandbox = true
  $$,
  '42501',
  NULL,
  '13. Authenticated user cannot escalate sandbox company by flipping is_sandbox to false'
);

-- Assertion 14: Authenticated user cannot reassign owner_id via UPDATE
SELECT throws_ok(
  $$
    UPDATE public.companies
    SET owner_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND is_sandbox = true
  $$,
  '42501',
  NULL,
  '14. Authenticated user cannot reassign company owner_id via UPDATE'
);

-- Assertion 15: Legitimate budget/tax update on owned sandbox succeeds
SELECT lives_ok(
  $$
    UPDATE public.companies
    SET available_cash_budget = 1500000, tax_slab_rate = 25.168
    WHERE owner_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      AND is_sandbox = true
  $$,
  '15. Legitimate budget and tax updates on owned sandbox continue working'
);

-- Assertion 16: Anonymous authenticated user can still run reset_judge_sandbox()
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT lives_ok(
  $$
    SELECT public.reset_judge_sandbox();
  $$,
  '16. reset_judge_sandbox() continues working for anonymous authenticated users'
);

-- Assertion 17: Anonymous authenticated user can still run seed_judge_sandbox()
SELECT lives_ok(
  $$
    SELECT public.seed_judge_sandbox();
  $$,
  '17. seed_judge_sandbox() continues working for anonymous authenticated users'
);

SELECT * FROM finish();
ROLLBACK;
