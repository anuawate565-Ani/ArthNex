-- Migration 022 (Three-Way Match Authoritative Invoice-Line Integrity) pgTAP Suite
-- Covers AUD-021-01 and AUD-021-02:
--   1. Forged price/tax matching PO while disagreeing with persisted invoice line
--   2. Unlinked invoice atomic PO binding & subsequent conflicting-PO rejection
--   3. Header-only invoice (no invoice_line_items) rejection
--   4. Blank SKU PO line rejection
--   5. Duplicate SKU across multiple invoice lines ambiguity rejection + explicit invoice_line_id success
--   6. Conflicting/foreign invoice_line_id rejection
--   7. Case/whitespace SKU normalization without collapsing distinct SKUs
--   8. Partial & full allocation ceilings (invoice line & accepted receipt qty)
--   9. Replay idempotency & conflicting replay rejection (incl. invoice_line_id)
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(17);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '99999999-9999-4999-8999-000000000041',
  'authenticated', 'authenticated', 'm22-owner@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
) ON CONFLICT (id) DO NOTHING;

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000041', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000041","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m22.ws', public.provision_user_workspace('M22 Integrity Co')::text, true); END $$;

-- Seed vendor + POs
DO $$ BEGIN PERFORM set_config(
  'm22.vendor',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M22-SEED', 1000, 1000, 0, 0, 'INR', '2026-01-01'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched'
  )->>'vendor_id'),
  true
); END $$;

DO $$ BEGIN PERFORM set_config(
  'm22.po1',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m22.ws')::uuid, current_setting('m22.vendor')::uuid, 'M22-PO-1', '2026-01-01'::date,
    30, true, 10000, 1800, 11800, 'PO 1',
    '[{"line_number":1,"description":"Shaft","sku":"SHAFT-22","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":18,"line_total":11800}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm22.po2',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m22.ws')::uuid, current_setting('m22.vendor')::uuid, 'M22-PO-2', '2026-01-02'::date,
    30, true, 10000, 1800, 11800, 'PO 2 same vendor',
    '[{"line_number":1,"description":"Shaft","sku":"SHAFT-22","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":18,"line_total":11800}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm22.po_blank',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m22.ws')::uuid, current_setting('m22.vendor')::uuid, 'M22-PO-BLANK', '2026-01-03'::date,
    30, true, 5000, 0, 5000, 'Blank SKU PO',
    '[{"line_number":1,"description":"Unlabelled","sku":"   ","quantity":50,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":5000}]'::jsonb
  )::text),
  true
); END $$;

DO $$ BEGIN PERFORM set_config('m22.l1', (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m22.po1')::uuid LIMIT 1), true); END $$;
DO $$ BEGIN PERFORM set_config('m22.l2', (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m22.po2')::uuid LIMIT 1), true); END $$;
DO $$ BEGIN PERFORM set_config('m22.l_blank', (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m22.po_blank')::uuid LIMIT 1), true); END $$;

INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
VALUES
  (current_setting('m22.ws')::uuid, current_setting('m22.po1')::uuid, current_setting('m22.l1')::uuid, 'M22-GRN-1', '2026-01-04', 50, 50, 0),
  (current_setting('m22.ws')::uuid, current_setting('m22.po2')::uuid, current_setting('m22.l2')::uuid, 'M22-GRN-2', '2026-01-04', 50, 50, 0),
  (current_setting('m22.ws')::uuid, current_setting('m22.po_blank')::uuid, current_setting('m22.l_blank')::uuid, 'M22-GRN-BLANK', '2026-01-04', 50, 50, 0);

DO $$ BEGIN PERFORM set_config('m22.grn1', (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m22.ws')::uuid AND grn_number = 'M22-GRN-1'), true); END $$;
DO $$ BEGIN PERFORM set_config('m22.grn2', (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m22.ws')::uuid AND grn_number = 'M22-GRN-2'), true); END $$;
DO $$ BEGIN PERFORM set_config('m22.grn_blank', (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m22.ws')::uuid AND grn_number = 'M22-GRN-BLANK'), true); END $$;

-- Invoice with forged price (invoice says 120, PO says 100)
DO $$ BEGIN PERFORM set_config(
  'm22.inv_price_diff',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m22.po1')::uuid, 'M22-PO-1',
    'M22-INV-PDIFF', 2832, 2400, 432, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'mismatch', NULL::jsonb,
    '[{"line_number":1,"description":"Shaft","sku":"SHAFT-22","quantity":20,"unit":"NOS","unit_price":120,"discount_amount":0,"tax_rate":18,"line_total":2832}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

-- Invoice with tax difference (invoice says 12%, PO says 18%)
DO $$ BEGIN PERFORM set_config(
  'm22.inv_tax_diff',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m22.po1')::uuid, 'M22-PO-1',
    'M22-INV-TDIFF', 2240, 2000, 240, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'mismatch', NULL::jsonb,
    '[{"line_number":1,"description":"Shaft","sku":"SHAFT-22","quantity":20,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":12,"line_total":2240}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

-- Header-only invoice (no line items)
DO $$ BEGIN PERFORM set_config(
  'm22.inv_header_only',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m22.po1')::uuid, 'M22-PO-1',
    'M22-INV-HDR', 1180, 1000, 180, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched'
  )->>'invoice_id'),
  true
); END $$;

-- Unlinked invoice with lowercase/padded SKU (valid match, qty 30)
DO $$ BEGIN PERFORM set_config(
  'm22.inv_unlinked_ok',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M22-INV-UNL-OK', 3540, 3000, 540, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched', NULL::jsonb,
    '[{"line_number":1,"description":"Shaft","sku":"  shaft-22  ","quantity":30,"unit":"nos","unit_price":100,"discount_amount":0,"tax_rate":18,"line_total":3540}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

-- Duplicate-SKU multi-line invoice (2 lines sharing SHAFT-22, qty 10 and qty 15)
DO $$ BEGIN PERFORM set_config(
  'm22.inv_dup_sku',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m22.po1')::uuid, 'M22-PO-1',
    'M22-INV-DUPSKU', 2950, 2500, 450, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'matched', NULL::jsonb,
    '[{"line_number":1,"description":"Shaft batch A","sku":"SHAFT-22","quantity":10,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":18,"line_total":1180},{"line_number":2,"description":"Shaft batch B","sku":"SHAFT-22","quantity":15,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":18,"line_total":1770}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

DO $$ BEGIN PERFORM set_config(
  'm22.dupsku_l1',
  (SELECT id::text FROM public.invoice_line_items WHERE invoice_id = current_setting('m22.inv_dup_sku')::uuid AND line_number = 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm22.dupsku_l2',
  (SELECT id::text FROM public.invoice_line_items WHERE invoice_id = current_setting('m22.inv_dup_sku')::uuid AND line_number = 2),
  true
); END $$;

-- Invoice for blank SKU PO
DO $$ BEGIN PERFORM set_config(
  'm22.inv_blank',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m22.ws')::uuid, 'M22 Vendor', 'UDYAM-MH-26-0099771', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m22.po_blank')::uuid, 'M22-PO-BLANK',
    'M22-INV-BLANK', 1000, 1000, 0, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched', NULL::jsonb,
    '[{"line_number":1,"description":"Unlabelled","sku":"","quantity":10,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":0,"line_total":1000}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

-- 1. AUD-021-01: Caller supplies PO unit_price (100) while invoice line is 120 -> REJECTED!
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_price_diff')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 10, 100, 18, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Cannot mark allocation Matched when invoice line unit_price or tax_rate differs from the PO line.',
  '1. Forged Matched allocation agreeing with PO price (100) but disagreeing with invoice line (120) is rejected'
);

-- 2. AUD-021-01: Caller supplies PO tax_rate (18) while invoice line is 12 -> REJECTED!
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_tax_diff')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 10, 100, 18, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Cannot mark allocation Matched when invoice line unit_price or tax_rate differs from the PO line.',
  '2. Forged Matched allocation agreeing with PO tax (18%) but disagreeing with invoice line (12%) is rejected'
);

-- 3. AUD-021-01: Caller supplies forged unit_price even on Mismatch status -> REJECTED!
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_price_diff')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 10, 99, 18, 'Mismatch', 1, NULL, NULL
     ) $$,
  'P0001', 'Allocation unit_price or tax_rate must match the persisted invoice line.',
  '3. Caller-supplied price mismatching persisted invoice line is rejected even as Mismatch'
);

-- 4. AUD-021-01: Legitimate Mismatch using persisted invoice line values (120, 18%) succeeds
SELECT ok(
  public.allocate_three_way_match(
    current_setting('m22.ws')::uuid, current_setting('m22.inv_price_diff')::uuid,
    current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
    'SHAFT-22', 'NOS', 5, 120, 18, 'Mismatch', 1, NULL, NULL
  ) IS NOT NULL,
  '4. Honest Mismatch allocation recording persisted invoice line price (120) succeeds'
);

-- 5. AUD-021-02: Header-only invoice without invoice_line_items rejected
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_header_only')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 5, 100, 18, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Header-only or missing invoice line: verified invoice line-item evidence is required for three-way match allocation.',
  '5. Header-only invoice without verified line-item evidence is rejected'
);

-- 6. AUD-021-02: Blank PO line SKU rejected
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_blank')::uuid,
       current_setting('m22.po_blank')::uuid, current_setting('m22.grn_blank')::uuid,
       '', 'NOS', 5, 100, 0, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Purchase order line SKU is blank; authoritative SKU is required for three-way match allocation.',
  '6. Blank PO line SKU is rejected'
);

-- 7. AUD-021-02: Duplicate SKU across two invoice lines without invoice_line_id rejected as ambiguous
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 10, 100, 18, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Ambiguous invoice line match: multiple invoice lines share this SKU; specify invoice_line_id explicitly.',
  '7. Duplicate SKU without explicit invoice_line_id is rejected as ambiguous'
);

-- 8. AUD-021-02: Foreign invoice_line_id belonging to another invoice rejected
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 10, 100, 18, 'Matched', 1, NULL,
       (SELECT id FROM public.invoice_line_items WHERE invoice_id = current_setting('m22.inv_price_diff')::uuid LIMIT 1)
     ) $$,
  'P0001', 'Invoice line does not belong to the specified workspace and invoice.',
  '8. Foreign invoice_line_id from a different invoice is rejected'
);

-- 9. AUD-021-02: Explicit invoice_line_id resolves batch A cleanly (partial 6 of 10)
DO $$ BEGIN PERFORM set_config(
  'm22.dupsku_alloc1',
  public.allocate_three_way_match(
    current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
    current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
    'SHAFT-22', 'NOS', 6, 100, 18, 'Partially Matched', 1,
    'cccccccc-2222-4222-8222-000000000001'::uuid,
    current_setting('m22.dupsku_l1')::uuid
  )::text,
  true
); END $$;
SELECT ok(current_setting('m22.dupsku_alloc1') IS NOT NULL, '9. Partial allocation (6/10) with explicit invoice_line_id succeeds');

-- 10. AUD-021-02: Exceeding batch A line qty (6 + 5 > 10) rejected even though batch B has 15 left
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 5, 100, 18, 'Matched', 1, NULL,
       current_setting('m22.dupsku_l1')::uuid
     ) $$,
  'P0001', 'Allocated quantity exceeds invoice eligible line quantity',
  '10. Exceeding specific invoice line qty ceiling (6 + 5 > 10) is rejected'
);

-- 11. AUD-021-02: Replay with conflicting invoice_line_id raises 23505
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 6, 100, 18, 'Partially Matched', 1,
       'cccccccc-2222-4222-8222-000000000001'::uuid,
       current_setting('m22.dupsku_l2')::uuid
     ) $$,
  '23505', NULL,
  '11. Replay with same request_id but different invoice_line_id raises 23505'
);

-- 12. AUD-021-02: Unlinked invoice normalizes padded/lowercase SKU & atomically binds to PO-1
DO $$ BEGIN PERFORM set_config(
  'm22.unl_alloc',
  public.allocate_three_way_match(
    current_setting('m22.ws')::uuid, current_setting('m22.inv_unlinked_ok')::uuid,
    current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
    '  SHAFT-22 ', 'nos', 20, 100, 18, 'Partially Matched', 1, NULL, NULL
  )::text,
  true
); END $$;
SELECT is(
  (SELECT po_id::text FROM public.invoices WHERE id = current_setting('m22.inv_unlinked_ok')::uuid),
  current_setting('m22.po1'),
  '12. First valid allocation atomically binds unlinked invoice to PO-1'
);

-- 13. AUD-021-02: Second allocation attempt against PO-2 on previously unlinked invoice is rejected
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_unlinked_ok')::uuid,
       current_setting('m22.po2')::uuid, current_setting('m22.grn2')::uuid,
       'SHAFT-22', 'NOS', 5, 100, 18, 'Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Invoice is linked to a different purchase order; cannot allocate against this PO.',
  '13. Previously unlinked invoice cannot be allocated against conflicting PO-2 after binding to PO-1'
);

-- 14. AUD-021-02: Normalized SKU & unit stored cleanly
SELECT is(
  (SELECT line_sku || '|' || unit || '|' || rule_version FROM public.three_way_match_allocations WHERE id = current_setting('m22.unl_alloc')::uuid),
  'SHAFT-22|NOS|decision-v3',
  '14. Allocation stores normalized SKU, normalized unit, and rule_version decision-v3'
);

-- 15. AUD-021-02: Batch B allocation of 15/15 fits within GRN-1 accepted 50 (5 + 6 + 20 + 15 = 46)
SELECT ok(
  public.allocate_three_way_match(
    current_setting('m22.ws')::uuid, current_setting('m22.inv_dup_sku')::uuid,
    current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
    'SHAFT-22', 'NOS', 15, 100, 18, 'Matched', 1, NULL,
    current_setting('m22.dupsku_l2')::uuid
  ) IS NOT NULL,
  '15. Batch B full allocation (15/15) succeeds bringing GRN-1 allocated total to 46/50'
);

-- 16. AUD-021-02: Accepted receipt qty ceiling (46 + 5 = 51 > 50) rejected even though inv_unlinked_ok has 10 left
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m22.ws')::uuid, current_setting('m22.inv_unlinked_ok')::uuid,
       current_setting('m22.po1')::uuid, current_setting('m22.grn1')::uuid,
       'SHAFT-22', 'NOS', 5, 100, 18, 'Partially Matched', 1, NULL, NULL
     ) $$,
  'P0001', 'Allocated quantity exceeds accepted receipt quantity',
  '16. Exceeding accepted receipt ceiling (46 + 5 = 51 > 50) is rejected despite remaining invoice line qty'
);

-- 17. All 4 committed allocations carry non-null authoritative invoice_line_id
SELECT is(
  (SELECT count(*)::int FROM public.three_way_match_allocations WHERE company_id = current_setting('m22.ws')::uuid AND invoice_line_id IS NOT NULL),
  4,
  '17. All 4 committed allocations carry non-null authoritative invoice_line_id'
);

SELECT * FROM finish();
ROLLBACK;
