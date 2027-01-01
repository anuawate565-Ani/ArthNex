-- Migration 021 (Three-Way Match Allocation Integrity Hardening) pgTAP Suite
-- Covers M20-H1..M20-H5: same-vendor different PO, cancelled PO, SKU/unit/price/tax,
-- direct INSERT block, replay idempotency, and invoice line-quantity ceiling.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(12);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '99999999-9999-4999-8999-000000000031',
  'authenticated', 'authenticated', 'm21-owner@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
) ON CONFLICT (id) DO NOTHING;

SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-000000000031', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-000000000031","role":"authenticated","is_anonymous":false}', true); END $$;
DO $$ BEGIN PERFORM set_config('m21.ws', public.provision_user_workspace('M21 Match Hardening Co')::text, true); END $$;

-- Seed vendor + PO-1 (active, 100 units) + PO-2 (same vendor, active) + PO-CANCEL (cancelled)
DO $$ BEGIN PERFORM set_config(
  'm21.vendor',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m21.ws')::uuid, 'M21 Vendor', 'UDYAM-MH-26-0099661', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M21-SEED-INV', 5000, 5000, 0, 0, 'INR', '2026-01-01'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched'
  )->>'vendor_id'),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.po1',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m21.ws')::uuid, current_setting('m21.vendor')::uuid, 'M21-PO-1', '2026-01-01'::date,
    30, true, 10000, 0, 10000, 'PO 1',
    '[{"line_number":1,"description":"Gear","sku":"GEAR-21","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.po2',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m21.ws')::uuid, current_setting('m21.vendor')::uuid, 'M21-PO-2', '2026-01-02'::date,
    30, true, 10000, 0, 10000, 'PO 2 same vendor',
    '[{"line_number":1,"description":"Gear","sku":"GEAR-21","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
  )::text),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.po_cancel',
  (SELECT public.create_purchase_order_atomic(
    current_setting('m21.ws')::uuid, current_setting('m21.vendor')::uuid, 'M21-PO-CXL', '2026-01-03'::date,
    30, true, 10000, 0, 10000, 'PO cancelled',
    '[{"line_number":1,"description":"Gear","sku":"GEAR-21","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
  )::text),
  true
); END $$;

DO $$ BEGIN PERFORM set_config(
  'm21.line1',
  (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m21.po1')::uuid LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.line2',
  (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m21.po2')::uuid LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.line_cxl',
  (SELECT id::text FROM public.po_line_items WHERE po_id = current_setting('m21.po_cancel')::uuid LIMIT 1),
  true
); END $$;

-- Seed receipts before cancelling PO-CXL
INSERT INTO public.goods_receipts (company_id, po_id, line_id, grn_number, received_on, received, accepted, rejected)
VALUES
  (current_setting('m21.ws')::uuid, current_setting('m21.po1')::uuid, current_setting('m21.line1')::uuid, 'M21-GRN-1', '2026-01-02', 100, 100, 0),
  (current_setting('m21.ws')::uuid, current_setting('m21.po2')::uuid, current_setting('m21.line2')::uuid, 'M21-GRN-2', '2026-01-03', 100, 100, 0),
  (current_setting('m21.ws')::uuid, current_setting('m21.po_cancel')::uuid, current_setting('m21.line_cxl')::uuid, 'M21-GRN-CXL', '2026-01-04', 50, 50, 0);

RESET ROLE;
UPDATE public.purchase_orders SET status = 'Cancelled' WHERE id = current_setting('m21.po_cancel')::uuid;
SET LOCAL ROLE authenticated;

DO $$ BEGIN PERFORM set_config(
  'm21.grn1',
  (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m21.ws')::uuid AND grn_number = 'M21-GRN-1' LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.grn2',
  (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m21.ws')::uuid AND grn_number = 'M21-GRN-2' LIMIT 1),
  true
); END $$;
DO $$ BEGIN PERFORM set_config(
  'm21.grn_cxl',
  (SELECT id::text FROM public.goods_receipts WHERE company_id = current_setting('m21.ws')::uuid AND grn_number = 'M21-GRN-CXL' LIMIT 1),
  true
); END $$;

-- Create invoice linked to PO-1 with line item quantity = 40
DO $$ BEGIN PERFORM set_config(
  'm21.inv1',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m21.ws')::uuid, 'M21 Vendor', 'UDYAM-MH-26-0099661', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, current_setting('m21.po1')::uuid, 'M21-PO-1',
    'M21-INV-1', 4000, 4000, 0, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'matched', NULL::jsonb,
    '[{"line_number":1,"description":"Gear","sku":"GEAR-21","quantity":40,"unit":"NOS","unit_price":100,"discount_amount":0,"tax_rate":0,"line_total":4000}]'::jsonb
  )->>'invoice_id'),
  true
); END $$;

-- Create unlinked invoice for cancelled PO test
DO $$ BEGIN PERFORM set_config(
  'm21.inv_unlinked',
  (SELECT public.create_invoice_bundle_atomic(
    current_setting('m21.ws')::uuid, 'M21 Vendor', 'UDYAM-MH-26-0099661', '2022-01-01'::date,
    NULL::text, 'Micro', 'Manufacturing', true, NULL::uuid, NULL::text,
    'M21-INV-UNL', 2000, 2000, 0, 0, 'INR', '2026-01-05'::date, true, 30, 'receipt',
    NULL::text, 'none', NULL::uuid, 'unmatched'
  )->>'invoice_id'),
  true
); END $$;

-- 1. Direct table INSERT denied to authenticated (M20-H4)
SELECT throws_ok(
  $$ INSERT INTO public.three_way_match_allocations (company_id, invoice_id, po_id, receipt_id, line_sku, unit, allocated_qty, unit_price, tax_rate, match_status)
     VALUES (current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid, current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid, 'GEAR-21', 'NOS', 10, 100, 0, 'Matched') $$,
  '42501', NULL,
  '1. Direct INSERT into three_way_match_allocations denied to authenticated'
);

-- 2. Same-vendor different PO allocation rejected (M20-H1)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po2')::uuid, current_setting('m21.grn2')::uuid,
       'GEAR-21', 'NOS', 10, 100, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Invoice is linked to a different purchase order; cannot allocate against this PO.',
  '2. Rejects allocating PO-1 invoice against same-vendor PO-2 receipt'
);

-- 3. Cancelled PO allocation rejected (M20-H2)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv_unlinked')::uuid,
       current_setting('m21.po_cancel')::uuid, current_setting('m21.grn_cxl')::uuid,
       'GEAR-21', 'NOS', 10, 100, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Cannot allocate goods receipts against a Cancelled purchase order.',
  '3. Rejects allocation against Cancelled purchase order'
);

-- 4. Mismatched SKU rejected (M20-H3)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'WRONG-SKU', 'NOS', 10, 100, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Allocation SKU does not match the purchase order line SKU.',
  '4. Rejects mismatched SKU'
);

-- 5. Mismatched unit rejected (M20-H3)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'GEAR-21', 'KG', 10, 100, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Allocation unit does not match the purchase order line unit.',
  '5. Rejects mismatched unit'
);

-- 6. Claiming Matched when unit_price differs from PO line rejected (M20-H3)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'GEAR-21', 'NOS', 10, 150, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Cannot mark allocation Matched when unit_price or tax_rate differs from the PO line.',
  '6. Rejects claiming Matched when unit_price differs from PO line'
);

-- 7. Claiming Matched when tax_rate differs from PO line rejected (M20-H3)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'GEAR-21', 'NOS', 10, 100, 18, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Cannot mark allocation Matched when unit_price or tax_rate differs from the PO line.',
  '7. Rejects claiming Matched when tax_rate differs from PO line'
);

-- 8. Valid allocation with request_id succeeds
DO $$ BEGIN PERFORM set_config(
  'm21.alloc1',
  public.allocate_three_way_match(
    current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
    current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
    'GEAR-21', 'NOS', 40, 100, 0, 'Matched', 1,
    'bbbbbbbb-2121-4121-8121-000000000001'::uuid
  )::text,
  true
); END $$;
SELECT ok(current_setting('m21.alloc1') IS NOT NULL, '8. Valid 40-unit allocation with request_id succeeds');

-- 9. Exact replay with same request_id returns identical allocation ID (idempotent)
SELECT is(
  public.allocate_three_way_match(
    current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
    current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
    'GEAR-21', 'NOS', 40, 100, 0, 'Matched', 1,
    'bbbbbbbb-2121-4121-8121-000000000001'::uuid
  )::text,
  current_setting('m21.alloc1'),
  '9. Replay with identical request_id returns same allocation ID'
);

-- 10. Reusing request_id with altered payload raises 23505
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'GEAR-21', 'NOS', 30, 100, 0, 'Partially Matched', 1,
       'bbbbbbbb-2121-4121-8121-000000000001'::uuid
     ) $$,
  '23505', NULL,
  '10. Reusing request_id with different parameters raises 23505 conflict'
);

-- 11. Exceeding invoice eligible line quantity (40 units) rejected even though GRN has 60 left (M20-H5)
SELECT throws_ok(
  $$ SELECT public.allocate_three_way_match(
       current_setting('m21.ws')::uuid, current_setting('m21.inv1')::uuid,
       current_setting('m21.po1')::uuid, current_setting('m21.grn1')::uuid,
       'GEAR-21', 'NOS', 1, 100, 0, 'Matched', 1, NULL
     ) $$,
  'P0001', 'Allocated quantity exceeds invoice eligible line quantity',
  '11. Rejects allocating beyond invoice eligible line quantity (40)'
);

-- 12. po_line_id populated and audited cleanly
SELECT is(
  (SELECT po_line_id::text FROM public.three_way_match_allocations WHERE id = current_setting('m21.alloc1')::uuid),
  current_setting('m21.line1'),
  '12. Allocation automatically records authoritative po_line_id'
);

SELECT * FROM finish();
ROLLBACK;
