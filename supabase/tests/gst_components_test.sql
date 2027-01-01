-- Final Critical Remediation (C-2): GST Component Persistence pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..013.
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
  '88888888-8888-4888-8888-00000000000a',
  'authenticated', 'authenticated', 'c2-user@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES ('c8888888-0000-4000-8000-000000000001', '88888888-8888-4888-8888-00000000000a', true, 'C2 Co');

-- 1. All 5 nullable columns exist on public.invoices
SELECT is(
  (
    SELECT count(*)::int
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'invoices'
      AND column_name IN ('cgst_amount', 'sgst_amount', 'igst_amount', 'other_charges', 'round_off')
  ),
  5,
  '1. All 5 GST & charge component columns exist on public.invoices'
);

-- 2. Old 28-arg overload is dropped (zero ambiguity)
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'create_invoice_bundle_atomic'
  ),
  1,
  '2. Exactly one create_invoice_bundle_atomic overload exists'
);

-- 3. Valid call with GST components & negative round_off succeeds as authenticated owner
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '88888888-8888-4888-8888-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"88888888-8888-4888-8888-00000000000a","role":"authenticated","is_anonymous":false}', true); END $$;

DO $$ BEGIN PERFORM set_config(
  'c2.res1',
  (public.create_invoice_bundle_atomic(
    'c8888888-0000-4000-8000-000000000001'::uuid,
    'C2 Precision Supplier',
    'UDYAM-MH-26-0099111',
    '2022-01-10'::date,
    '27ABCDE1234F1Z5',
    'Micro',
    'Manufacturing',
    false,
    NULL::uuid,
    NULL::text,
    'C2-INV-101',
    118050.00,
    100000.00,
    18000.00,
    0.00,
    'INR',
    '2027-02-15'::date,
    true,
    45,
    'receipt',
    NULL::text,
    'none',
    NULL::uuid,
    'unmatched',
    NULL::jsonb,
    '[]'::jsonb,
    NULL::jsonb,
    '[]'::jsonb,
    9000.00,
    9000.00,
    0.00,
    50.45,
    -0.45
  )->>'invoice_id'),
  true
); END $$;

SELECT is(
  (
    SELECT (
      cgst_amount = 9000.00
      AND sgst_amount = 9000.00
      AND igst_amount = 0.00
      AND other_charges = 50.45
      AND round_off = -0.45
    )
    FROM public.invoices
    WHERE id = current_setting('c2.res1')::uuid
  ),
  true,
  '3. create_invoice_bundle_atomic persists CGST, SGST, IGST, other_charges, and negative round_off'
);

-- 4. Legacy 28-arg positional/default call still works seamlessly
SELECT lives_ok(
  $$
  SELECT public.create_invoice_bundle_atomic(
    'c8888888-0000-4000-8000-000000000001'::uuid,
    'C2 Precision Supplier',
    'UDYAM-MH-26-0099111',
    '2022-01-10'::date,
    NULL::text,
    'Micro',
    'Manufacturing',
    false,
    NULL::uuid,
    NULL::text,
    'C2-INV-102',
    50000.00,
    NULL::numeric,
    NULL::numeric,
    NULL::numeric,
    'INR',
    '2027-02-16'::date,
    true,
    30,
    'receipt',
    NULL::text,
    'none',
    NULL::uuid,
    'unmatched'
  );
  $$,
  '4. Backward-compatible invocation omitting trailing GST params succeeds with NULLs'
);

-- 5-8. Negative CHECK constraints reject invalid CGST, SGST, IGST, other_charges
SELECT throws_ok(
  $$ INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, cgst_amount)
     VALUES ('c8888888-0000-4000-8000-000000000001', (SELECT vendor_id FROM public.invoices WHERE id = current_setting('c2.res1')::uuid), 'C2-BAD-1', 1000, '2027-02-16', true, 15, -1) $$,
  '23514', NULL,
  '5. Negative cgst_amount is rejected by CHECK constraint'
);

SELECT throws_ok(
  $$ INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, sgst_amount)
     VALUES ('c8888888-0000-4000-8000-000000000001', (SELECT vendor_id FROM public.invoices WHERE id = current_setting('c2.res1')::uuid), 'C2-BAD-2', 1000, '2027-02-16', true, 15, -1) $$,
  '23514', NULL,
  '6. Negative sgst_amount is rejected by CHECK constraint'
);

SELECT throws_ok(
  $$ INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, igst_amount)
     VALUES ('c8888888-0000-4000-8000-000000000001', (SELECT vendor_id FROM public.invoices WHERE id = current_setting('c2.res1')::uuid), 'C2-BAD-3', 1000, '2027-02-16', true, 15, -1) $$,
  '23514', NULL,
  '7. Negative igst_amount is rejected by CHECK constraint'
);

SELECT throws_ok(
  $$ INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days, other_charges)
     VALUES ('c8888888-0000-4000-8000-000000000001', (SELECT vendor_id FROM public.invoices WHERE id = current_setting('c2.res1')::uuid), 'C2-BAD-4', 1000, '2027-02-16', true, 15, -1) $$,
  '23514', NULL,
  '8. Negative other_charges is rejected by CHECK constraint'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;