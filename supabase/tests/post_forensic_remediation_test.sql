-- Migration 020 (Post-Forensic Audit Remediation — FEAT-001 & UI-001) pgTAP Suite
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
    '99999999-9999-4999-8999-000000000021',
    'authenticated', 'authenticated', 'm20-owner@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '99999999-9999-4999-8999-000000000022',
    'authenticated', 'authenticated', 'm20-other@example.test', 'not-used',
    now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
  )
ON CONFLICT (id) DO NOTHING;

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000021', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000021","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m20.ws1', public.provision_user_workspace('M20 Match Co')::text, true); END $$;

-- Seed vendor, 2 invoices (60 + 40 = 100 units), PO (100 units), GRN1 (80), GRN2 (20)
DO $$ BEGIN PERFORM set_config(
  'm20.vendor',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m20.ws1')::uuid, 'M20 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M20-INV-A', 6000, 6000, 0, 0, 'INR', '2026-01-01'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched', NULL::jsonb,
    '[{"line_number":1,"description":"Ring","sku":"RING-M20","quantity":60,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":0,"line_total":6000}]'::jsonb
  )->>'vendor_id'),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm20.inv_a',
  (SELECT id::text FROM public.invoices WHERE company_id = current_setting('m20.ws1')::uuid AND invoice_number = 'M20-INV-A' LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm20.inv_b',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m20.ws1')::uuid, 'M20 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M20-INV-B', 4000, 4000, 0, 0, 'INR', '2026-01-02'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched', NULL::jsonb,
    '[{"line_number":1,"description":"Ring","sku":"RING-M20","quantity":40,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":0,"line_total":4000}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm20.po',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m20.ws1')::uuid, current_setting('m20.vendor')::uuid, 'M20-PO-100', '2026-01-01'::date,
    30, true, 10000, 0, 10000, 'M20 PO',
    '[{"line_number":1,"description":"Ring","sku":"RING-M20","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm20.po_line',
  (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m20.po')::uuid LIMIT 1),
  true
); END $$;

INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
VALUES
  (current_setting('m20.ws1')::uuid, current_setting('m20.po')::uuid, current_setting('m20.po_line')::uuid, 'M20-GRN-1', '2026-01-02', 80, 80, 0),
  (current_setting('m20.ws1')::uuid, current_setting('m20.po')::uuid, current_setting('m20.po_line')::uuid, 'M20-GRN-2', '2026-01-03', 20, 20, 0);

DO $$ BEGIN PERFORM set_config(
  'm20.grn1',
  (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m20.ws1')::uuid AND grn_number = 'M20-GRN-1' LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm20.grn2',
  (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m20.ws1')::uuid AND grn_number = 'M20-GRN-2' LIMIT 1),
  true
); END $$;

-- 1. Allocate 60 units from GRN-1 to Invoice A
SELECT lives_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m20.ws1')::uuid, current_setting('m20.inv_a')::uuid,
       current_setting('m20.po')::uuid, current_setting('m20.grn1')::uuid,
       'RING-M20', 'NOS', 60, 100, 0, 'Matched', 1
     ) $$,
  '1. Allocates 60 accepted units from GRN-1 to Invoice A'
);

-- 2. Allocate remaining 20 units from GRN-1 to Invoice B
SELECT lives_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m20.ws1')::uuid, current_setting('m20.inv_b')::uuid,
       current_setting('m20.po')::uuid, current_setting('m20.grn1')::uuid,
       'RING-M20', 'NOS', 20, 100, 0, 'Partially Matched', 1
     ) $$,
  '2. Allocates remaining 20 accepted units from GRN-1 to Invoice B'
);

-- 3. Attempting to allocate 1 extra unit from exhausted GRN-1 MUST fail
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m20.ws1')::uuid, current_setting('m20.inv_b')::uuid,
       current_setting('m20.po')::uuid, current_setting('m20.grn1')::uuid,
       'RING-M20', 'NOS', 1, 100, 0, 'Matched', 1
     ) $$,
  'P0001', 'Allocated quantity exceeds accepted receipt quantity',
  '3. Rejects 1 extra unit beyond accepted receipt quantity'
);

-- 4. Allocate remaining 20 units from GRN-2 to Invoice B => total 100 allocated
SELECT lives_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m20.ws1')::uuid, current_setting('m20.inv_b')::uuid,
       current_setting('m20.po')::uuid, current_setting('m20.grn2')::uuid,
       'RING-M20', 'NOS', 20, 100, 0, 'Matched', 1
     ) $$,
  '4. Allocates 20 accepted units from GRN-2 to Invoice B'
);

-- 5. Total allocated across PO equals exactly 100
SELECT is(
  (SELECT sum(allocated_qty)::numeric FROM public.three_way_match_allocations WHERE company_id = current_setting('m20.ws1')::uuid AND po_id = current_setting('m20.po')::uuid),
  100.0000::numeric,
  '5. Total allocated quantity equals exactly 100'
);

-- 6. Audit event captured in workspace_audit for three_way_match_allocations
SELECT ok(
  (SELECT count(*)::int >= 3 FROM public.workspace_audit WHERE company_id = current_setting('m20.ws1')::uuid AND entity = 'three_way_match_allocations'),
  '6. workspace_audit records three_way_match_allocations events'
);

-- 7. Supporting cursor search index exists
RESET ROLE;
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'workspace_audit' AND indexname = 'idx_workspace_audit_filter_cursor'
  ),
  '7. idx_workspace_audit_filter_cursor index exists for UI-001'
);

-- 8. Cross-tenant user sees 0 rows and cannot allocate against ws1 receipt
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000022', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000022","role":"authenticated","is_anonymous":false}', true); END $$;
SELECT is(
  (SELECT count(*)::int FROM public.three_way_match_allocations WHERE company_id = current_setting('m20.ws1')::uuid),
  0,
  '8. Cross-tenant user sees 0 match allocations from ws1'
);
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m20.ws1')::uuid, current_setting('m20.inv_a')::uuid,
       current_setting('m20.po')::uuid, current_setting('m20.grn2')::uuid,
       'RING-M20', 'NOS', 1, 100, 0, 'Matched', 1
     ) $$,
  '42501', NULL,
  '9. Cross-tenant user denied allocate_three_way_match on ws1'
);

-- 10. Direct DELETE denied to authenticated role
SELECT throws_ok(
  $$ DELETE FROM public.three_way_match_allocations WHERE company_id = current_setting('m20.ws1')::uuid $$,
  '42501', NULL,
  '10. Direct DELETE on three_way_match_allocations denied to authenticated'
);

SELECT * FROM finish();
ROLLBACK;
