-- pgTAP test suite for migration 018 (R3-M-03 non-negative checks & R3-L-06 pg_temp._po_map)
BEGIN;
SELECT plan(6);

INSERT INTO auth.users (id, email, is_anonymous, email_confirmed_at)
VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-000000000018'::uuid,
  NULL,
  true,
  NULL
)
ON CONFLICT (id) DO NOTHING;

-- 1. seed_judge_sandbox_018 (called by 019 wrapper) uses pg_temp._po_map explicitly
SELECT ok(
  pg_get_functiondef(coalesce(to_regprocedure('public.seed_judge_sandbox_018()'), 'public.seed_judge_sandbox()'::regprocedure)) LIKE '%pg_temp._po_map%',
  'seed_judge_sandbox qualifies pg_temp._po_map under empty search_path'
);

-- 2. seed_judge_sandbox executes cleanly and returns sandbox UUID for anonymous user
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000018', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-4aaa-8aaa-000000000018","role":"authenticated","is_anonymous":true}', true); END $$;
SELECT ok(
  public.seed_judge_sandbox() IS NOT NULL,
  'seed_judge_sandbox creates isolated sandbox with pg_temp._po_map'
);
RESET ROLE;

-- 3–5. Reject negative subtotal, tax_amount, discount_amount
SELECT throws_ok(
  $$INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, subtotal, delivery_date, has_written_agreement, agreed_credit_days, status)
    SELECT id, (SELECT id FROM public.vendors WHERE company_id = c.id LIMIT 1), 'NEG-SUB-1', 1000, -10.00, '2027-02-01', true, 30, 'Pending'
    FROM public.companies c WHERE owner_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000018'::uuid LIMIT 1$$,
  '23514',
  NULL,
  'Rejects negative subtotal'
);

SELECT throws_ok(
  $$INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, tax_amount, delivery_date, has_written_agreement, agreed_credit_days, status)
    SELECT id, (SELECT id FROM public.vendors WHERE company_id = c.id LIMIT 1), 'NEG-TAX-1', 1000, -5.00, '2027-02-01', true, 30, 'Pending'
    FROM public.companies c WHERE owner_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000018'::uuid LIMIT 1$$,
  '23514',
  NULL,
  'Rejects negative tax_amount'
);

SELECT throws_ok(
  $$INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, discount_amount, delivery_date, has_written_agreement, agreed_credit_days, status)
    SELECT id, (SELECT id FROM public.vendors WHERE company_id = c.id LIMIT 1), 'NEG-DISC-1', 1000, -2.00, '2027-02-01', true, 30, 'Pending'
    FROM public.companies c WHERE owner_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000018'::uuid LIMIT 1$$,
  '23514',
  NULL,
  'Rejects negative discount_amount'
);

-- 6. Allows signed negative round_off with valid non-negative subtotal/tax/discount
SELECT lives_ok(
  $$INSERT INTO public.invoices (company_id, vendor_id, invoice_number, amount, subtotal, tax_amount, discount_amount, round_off, delivery_date, has_written_agreement, agreed_credit_days, status)
    SELECT id, (SELECT id FROM public.vendors WHERE company_id = c.id LIMIT 1), 'NEG-RO-OK', 1179.50, 1000.00, 180.00, 0.00, -0.50, '2027-02-01', true, 30, 'Pending'
    FROM public.companies c WHERE owner_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000018'::uuid LIMIT 1$$,
  'Permits signed negative round_off when other GST/charge fields are non-negative'
);

SELECT * FROM finish();
ROLLBACK;
