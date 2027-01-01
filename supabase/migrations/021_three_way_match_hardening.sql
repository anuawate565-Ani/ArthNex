-- ArthNex Migration 021: Three-Way Match Allocation Integrity Hardening
-- Closes all 5 hypotheses audited against migration 020:
--   M20-H1: Rejects allocating an invoice to a different PO of the same vendor when invoice.po_id is set.
--   M20-H2: Rejects allocating against a Cancelled Purchase Order.
--   M20-H3: Validates SKU, unit, price, and tax_rate against po_line_items (rejects falsely claiming 'Matched').
--   M20-H4: Revokes direct INSERT on three_way_match_allocations from authenticated; adds request_id replay idempotency.
--   M20-H5: Enforces invoice line-item quantity ceiling when matching invoice_line_items exist (FOR UPDATE locking).
--
-- Forward-only additive migration. Preserves migrations 001–020 intact.

BEGIN;

ALTER TABLE public.three_way_match_allocations
  ADD COLUMN IF NOT EXISTS po_line_id uuid,
  ADD COLUMN IF NOT EXISTS request_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS idx_match_alloc_company_request
  ON public.three_way_match_allocations (company_id, request_id)
  WHERE request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_match_alloc_company_invoice_line
  ON public.three_way_match_allocations (company_id, invoice_id, po_line_id);

-- Replace trigger guard with full invariant enforcement & proper row locking
CREATE OR REPLACE FUNCTION public.guard_match_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_receipt_company uuid;
  v_receipt_po uuid;
  v_receipt_line uuid;
  v_accepted numeric;
  v_prev_receipt_alloc numeric;
  v_inv_vendor uuid;
  v_inv_po uuid;
  v_inv_dup text;
  v_po_vendor uuid;
  v_po_status text;
  v_po_line_sku text;
  v_po_line_unit text;
  v_po_line_price numeric;
  v_po_line_tax numeric;
  v_inv_line_qty numeric;
  v_prev_inv_line_alloc numeric;
BEGIN
  -- 1. Lock goods_receipts row exclusively to prevent concurrent over-allocation
  SELECT gr.company_id, gr.po_id, gr.line_id, gr.accepted
    INTO STRICT v_receipt_company, v_receipt_po, v_receipt_line, v_accepted
  FROM public.goods_receipts gr
  WHERE gr.id = NEW.receipt_id
  FOR UPDATE;

  IF v_receipt_company IS DISTINCT FROM NEW.company_id OR v_receipt_po IS DISTINCT FROM NEW.po_id THEN
    RAISE EXCEPTION 'Receipt does not belong to the specified workspace and purchase order.'
      USING ERRCODE = '23503';
  END IF;

  -- 2. Lock PO row FOR SHARE and reject Cancelled POs (M20-H2)
  SELECT po.vendor_id, po.status
    INTO STRICT v_po_vendor, v_po_status
  FROM public.purchase_orders po
  WHERE po.id = NEW.po_id AND po.company_id = NEW.company_id
  FOR SHARE;

  IF v_po_status = 'Cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate goods receipts against a Cancelled purchase order.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 3. Lock invoice row FOR UPDATE (serializes concurrent allocations per invoice)
  SELECT i.vendor_id, i.po_id, i.duplicate_status
    INTO STRICT v_inv_vendor, v_inv_po, v_inv_dup
  FROM public.invoices i
  WHERE i.id = NEW.invoice_id AND i.company_id = NEW.company_id
  FOR UPDATE;

  IF v_inv_vendor IS DISTINCT FROM v_po_vendor THEN
    RAISE EXCEPTION 'Cross-vendor three-way match allocation is not permitted.'
      USING ERRCODE = 'P0001';
  END IF;

  -- M20-H1: Reject allocating to a different PO of the same vendor when invoice is already linked
  IF v_inv_po IS NOT NULL AND v_inv_po IS DISTINCT FROM NEW.po_id THEN
    RAISE EXCEPTION 'Invoice is linked to a different purchase order; cannot allocate against this PO.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_inv_dup = 'confirmed_duplicate' THEN
    RAISE EXCEPTION 'Confirmed duplicate invoices cannot allocate accepted receipt quantities.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 4. Validate SKU, unit, price, and tax against authoritative po_line_items (M20-H3)
  SELECT l.sku, l.unit, l.unit_price, l.tax_rate
    INTO STRICT v_po_line_sku, v_po_line_unit, v_po_line_price, v_po_line_tax
  FROM public.po_line_items l
  WHERE l.id = v_receipt_line AND l.company_id = NEW.company_id AND l.po_id = NEW.po_id;

  IF v_po_line_sku IS NOT NULL AND btrim(v_po_line_sku) <> ''
     AND btrim(COALESCE(NEW.line_sku, '')) IS DISTINCT FROM btrim(v_po_line_sku) THEN
    RAISE EXCEPTION 'Allocation SKU does not match the purchase order line SKU.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_po_line_unit IS NOT NULL AND btrim(v_po_line_unit) <> ''
     AND btrim(COALESCE(NEW.unit, '')) IS DISTINCT FROM btrim(v_po_line_unit) THEN
    RAISE EXCEPTION 'Allocation unit does not match the purchase order line unit.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.match_status = 'Matched'
     AND (NEW.unit_price IS DISTINCT FROM v_po_line_price OR NEW.tax_rate IS DISTINCT FROM v_po_line_tax) THEN
    RAISE EXCEPTION 'Cannot mark allocation Matched when unit_price or tax_rate differs from the PO line.'
      USING ERRCODE = 'P0001';
  END IF;

  NEW.po_line_id := v_receipt_line;

  -- 5. Enforce receipt accepted-quantity ceiling
  SELECT coalesce(sum(a.allocated_qty), 0)
    INTO v_prev_receipt_alloc
  FROM public.three_way_match_allocations a
  WHERE a.receipt_id = NEW.receipt_id
    AND a.company_id = NEW.company_id
    AND a.id IS DISTINCT FROM NEW.id;

  IF v_prev_receipt_alloc + NEW.allocated_qty > v_accepted THEN
    RAISE EXCEPTION 'Allocated quantity exceeds accepted receipt quantity'
      USING ERRCODE = 'P0001';
  END IF;

  -- 6. Enforce invoice eligible line quantity ceiling when matching invoice_line_items exist (M20-H5)
  IF v_po_line_sku IS NOT NULL AND btrim(v_po_line_sku) <> '' THEN
    SELECT sum(il.quantity)
      INTO v_inv_line_qty
    FROM public.invoice_line_items il
    WHERE il.company_id = NEW.company_id
      AND il.invoice_id = NEW.invoice_id
      AND il.sku = v_po_line_sku
      AND (v_po_line_unit IS NULL OR il.unit = v_po_line_unit);

    IF v_inv_line_qty IS NOT NULL THEN
      SELECT coalesce(sum(a.allocated_qty), 0)
        INTO v_prev_inv_line_alloc
      FROM public.three_way_match_allocations a
      WHERE a.company_id = NEW.company_id
        AND a.invoice_id = NEW.invoice_id
        AND a.po_line_id = v_receipt_line
        AND a.id IS DISTINCT FROM NEW.id;

      IF v_prev_inv_line_alloc + NEW.allocated_qty > v_inv_line_qty THEN
        RAISE EXCEPTION 'Allocated quantity exceeds invoice eligible line quantity'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  NEW.created_by := COALESCE(auth.uid(), NEW.created_by);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_match_allocation() FROM PUBLIC, anon, authenticated;

-- M20-H4: Block direct table INSERT by authenticated; force writes through RPC
REVOKE INSERT ON public.three_way_match_allocations FROM authenticated;

DROP FUNCTION IF EXISTS public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer);

CREATE OR REPLACE FUNCTION public.allocate_three_way_match(
  p_company_id uuid,
  p_invoice_id uuid,
  p_po_id uuid,
  p_receipt_id uuid,
  p_line_sku text,
  p_unit text,
  p_allocated_qty numeric,
  p_unit_price numeric,
  p_tax_rate numeric,
  p_match_status text,
  p_match_version integer DEFAULT 1,
  p_request_id uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_prior public.three_way_match_allocations%ROWTYPE;
  v_id uuid;
BEGIN
  IF NOT public.workspace_permitted(p_company_id) THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = '42501';
  END IF;

  IF p_request_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('match_alloc:' || p_company_id::text || ':' || p_request_id::text));
    SELECT * INTO v_prior
    FROM public.three_way_match_allocations
    WHERE company_id = p_company_id AND request_id = p_request_id;
    IF FOUND THEN
      IF (
        v_prior.invoice_id, v_prior.po_id, v_prior.receipt_id,
        v_prior.line_sku, v_prior.unit, v_prior.allocated_qty,
        v_prior.unit_price, v_prior.tax_rate, v_prior.match_status,
        v_prior.match_version
      ) IS DISTINCT FROM (
        p_invoice_id, p_po_id, p_receipt_id,
        p_line_sku, p_unit, p_allocated_qty,
        p_unit_price, p_tax_rate, p_match_status,
        p_match_version
      ) THEN
        RAISE EXCEPTION 'Request conflict: request_id already used with different allocation parameters.'
          USING ERRCODE = '23505';
      END IF;
      RETURN v_prior.id;
    END IF;
  END IF;

  INSERT INTO public.three_way_match_allocations (
    company_id, invoice_id, po_id, receipt_id,
    line_sku, unit, allocated_qty, unit_price, tax_rate,
    match_status, match_version, request_id, created_by
  )
  VALUES (
    p_company_id, p_invoice_id, p_po_id, p_receipt_id,
    p_line_sku, p_unit, p_allocated_qty, p_unit_price, p_tax_rate,
    p_match_status, p_match_version, p_request_id, auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid) TO authenticated;

COMMIT;
