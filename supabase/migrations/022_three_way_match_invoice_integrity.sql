-- ArthNex Migration 022: Three-Way Match Authoritative Invoice-Line Integrity
-- Remediates independent audit findings AUD-021-01 and AUD-021-02:
--   AUD-021-01: Validates unit_price, tax_rate, SKU, and unit against authoritative
--               persisted invoice_line_items (not only caller values vs po_line_items).
--               Rejects forged 'Matched' claims where invoice line disagrees with PO line
--               and rejects caller-supplied price/tax values that disagree with the persisted
--               invoice line.
--   AUD-021-02: Eliminates unlinked / header-only / blank-SKU / duplicate-SKU bypasses:
--               * Atomically links an unlinked invoice to the first valid PO under FOR UPDATE lock
--                 (preventing conflicting cross-PO allocations, including under concurrency).
--               * Rejects header-only invoices with no verified invoice_line_items.
--               * Normalizes SKU/unit consistently without collapsing distinct SKU identities.
--               * Rejects blank PO-line or invoice-line SKUs.
--               * Supports authoritative invoice_line_id for multi-line duplicate-SKU invoices
--                 and rejects ambiguous SKU-only allocation when multiple lines share a SKU.
--               * Enforces both invoice-line quantity and accepted-receipt quantity ceilings.
--               * Preserves cross-tenant, cross-vendor, cancelled-PO, confirmed-duplicate,
--                 and request_id replay idempotency guards.
--
-- Forward-only additive migration. Leaves migrations 001–021 intact.

BEGIN;

ALTER TABLE public.three_way_match_allocations
  ADD COLUMN IF NOT EXISTS invoice_line_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_match_alloc_invoice_line'
      AND conrelid = 'public.three_way_match_allocations'::regclass
  ) THEN
    ALTER TABLE public.three_way_match_allocations
      ADD CONSTRAINT fk_match_alloc_invoice_line
      FOREIGN KEY (invoice_line_id)
      REFERENCES public.invoice_line_items(id)
      ON DELETE CASCADE;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_match_alloc_company_inv_line_id
  ON public.three_way_match_allocations (company_id, invoice_id, invoice_line_id)
  WHERE invoice_line_id IS NOT NULL;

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
  v_po_number text;
  v_po_line_sku text;
  v_po_line_unit text;
  v_po_line_price numeric;
  v_po_line_tax numeric;
  v_norm_po_sku text;
  v_norm_po_unit text;
  v_norm_new_sku text;
  v_norm_new_unit text;
  v_inv_line_id uuid;
  v_inv_line_sku text;
  v_inv_line_unit text;
  v_inv_line_qty numeric;
  v_inv_line_price numeric;
  v_inv_line_tax numeric;
  v_norm_inv_sku text;
  v_norm_inv_unit text;
  v_match_count integer;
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
  SELECT po.vendor_id, po.status, po.po_number
    INTO STRICT v_po_vendor, v_po_status, v_po_number
  FROM public.purchase_orders po
  WHERE po.id = NEW.po_id AND po.company_id = NEW.company_id
  FOR SHARE;

  IF v_po_status = 'Cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate goods receipts against a Cancelled purchase order.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 3. Lock invoice row FOR UPDATE (serializes concurrent allocations and PO binding per invoice)
  SELECT i.vendor_id, i.po_id, i.duplicate_status
    INTO STRICT v_inv_vendor, v_inv_po, v_inv_dup
  FROM public.invoices i
  WHERE i.id = NEW.invoice_id AND i.company_id = NEW.company_id
  FOR UPDATE;

  IF v_inv_vendor IS DISTINCT FROM v_po_vendor THEN
    RAISE EXCEPTION 'Cross-vendor three-way match allocation is not permitted.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_inv_po IS NOT NULL AND v_inv_po IS DISTINCT FROM NEW.po_id THEN
    RAISE EXCEPTION 'Invoice is linked to a different purchase order; cannot allocate against this PO.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_inv_dup = 'confirmed_duplicate' THEN
    RAISE EXCEPTION 'Confirmed duplicate invoices cannot allocate accepted receipt quantities.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 4. Validate SKU and unit against authoritative po_line_items (reject blank SKUs)
  SELECT l.sku, l.unit, l.unit_price, l.tax_rate
    INTO STRICT v_po_line_sku, v_po_line_unit, v_po_line_price, v_po_line_tax
  FROM public.po_line_items l
  WHERE l.id = v_receipt_line AND l.company_id = NEW.company_id AND l.po_id = NEW.po_id;

  v_norm_po_sku := upper(regexp_replace(btrim(COALESCE(v_po_line_sku, '')), '\s+', ' ', 'g'));
  v_norm_new_sku := upper(regexp_replace(btrim(COALESCE(NEW.line_sku, '')), '\s+', ' ', 'g'));
  v_norm_po_unit := upper(btrim(COALESCE(v_po_line_unit, '')));
  v_norm_new_unit := upper(btrim(COALESCE(NEW.unit, '')));

  IF v_norm_po_sku = '' THEN
    RAISE EXCEPTION 'Purchase order line SKU is blank; authoritative SKU is required for three-way match allocation.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_norm_new_sku = '' OR v_norm_new_sku IS DISTINCT FROM v_norm_po_sku THEN
    RAISE EXCEPTION 'Allocation SKU does not match the purchase order line SKU.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_norm_po_unit <> '' AND v_norm_new_unit IS DISTINCT FROM v_norm_po_unit THEN
    RAISE EXCEPTION 'Allocation unit does not match the purchase order line unit.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 5. Resolve and lock authoritative invoice_line_items row (AUD-021-01 / AUD-021-02)
  IF NEW.invoice_line_id IS NOT NULL THEN
    SELECT il.id, il.sku, il.unit, il.quantity, il.unit_price, il.tax_rate
      INTO v_inv_line_id, v_inv_line_sku, v_inv_line_unit, v_inv_line_qty, v_inv_line_price, v_inv_line_tax
    FROM public.invoice_line_items il
    WHERE il.id = NEW.invoice_line_id
      AND il.company_id = NEW.company_id
      AND il.invoice_id = NEW.invoice_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice line does not belong to the specified workspace and invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    v_norm_inv_sku := upper(regexp_replace(btrim(COALESCE(v_inv_line_sku, '')), '\s+', ' ', 'g'));
    v_norm_inv_unit := upper(btrim(COALESCE(v_inv_line_unit, '')));

    IF v_norm_inv_sku = '' OR v_norm_inv_sku IS DISTINCT FROM v_norm_po_sku THEN
      RAISE EXCEPTION 'Invoice line SKU does not match the purchase order line SKU.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_norm_po_unit <> '' AND v_norm_inv_unit IS DISTINCT FROM v_norm_po_unit THEN
      RAISE EXCEPTION 'Invoice line unit does not match the purchase order line unit.'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    SELECT count(*)
      INTO v_match_count
    FROM public.invoice_line_items il
    WHERE il.company_id = NEW.company_id
      AND il.invoice_id = NEW.invoice_id
      AND upper(regexp_replace(btrim(COALESCE(il.sku, '')), '\s+', ' ', 'g')) = v_norm_po_sku
      AND (
        v_norm_po_unit = ''
        OR upper(btrim(COALESCE(il.unit, ''))) = v_norm_po_unit
      );

    IF v_match_count = 0 THEN
      RAISE EXCEPTION 'Header-only or missing invoice line: verified invoice line-item evidence is required for three-way match allocation.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_match_count > 1 THEN
      RAISE EXCEPTION 'Ambiguous invoice line match: multiple invoice lines share this SKU; specify invoice_line_id explicitly.'
        USING ERRCODE = 'P0001';
    END IF;

    SELECT il.id, il.sku, il.unit, il.quantity, il.unit_price, il.tax_rate
      INTO STRICT v_inv_line_id, v_inv_line_sku, v_inv_line_unit, v_inv_line_qty, v_inv_line_price, v_inv_line_tax
    FROM public.invoice_line_items il
    WHERE il.company_id = NEW.company_id
      AND il.invoice_id = NEW.invoice_id
      AND upper(regexp_replace(btrim(COALESCE(il.sku, '')), '\s+', ' ', 'g')) = v_norm_po_sku
      AND (
        v_norm_po_unit = ''
        OR upper(btrim(COALESCE(il.unit, ''))) = v_norm_po_unit
      )
    FOR UPDATE;
  END IF;

  -- 6. Validate price and tax_rate against BOTH authoritative PO line AND invoice line (AUD-021-01)
  IF NEW.match_status = 'Matched' THEN
    IF NEW.unit_price IS DISTINCT FROM v_po_line_price
       OR NEW.tax_rate IS DISTINCT FROM v_po_line_tax THEN
      RAISE EXCEPTION 'Cannot mark allocation Matched when unit_price or tax_rate differs from the PO line.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_inv_line_price IS DISTINCT FROM v_po_line_price
       OR v_inv_line_tax IS DISTINCT FROM v_po_line_tax THEN
      RAISE EXCEPTION 'Cannot mark allocation Matched when invoice line unit_price or tax_rate differs from the PO line.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Caller-supplied price and tax must match the persisted invoice line for all statuses
  -- (prevents forging or disguising billed pricing in allocation records).
  IF NEW.unit_price IS DISTINCT FROM v_inv_line_price
     OR NEW.tax_rate IS DISTINCT FROM v_inv_line_tax THEN
    RAISE EXCEPTION 'Allocation unit_price or tax_rate must match the persisted invoice line.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.match_status = 'Partially Matched'
     AND (v_inv_line_price IS DISTINCT FROM v_po_line_price
       OR v_inv_line_tax IS DISTINCT FROM v_po_line_tax) THEN
    RAISE EXCEPTION 'Cannot mark allocation Partially Matched when invoice line unit_price or tax_rate differs from the PO line; record as Mismatch.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 7. Store authoritative normalized references
  NEW.po_line_id := v_receipt_line;
  NEW.invoice_line_id := v_inv_line_id;
  NEW.line_sku := v_norm_po_sku;
  NEW.unit := CASE WHEN v_norm_po_unit <> '' THEN v_norm_po_unit ELSE v_norm_new_unit END;

  -- 8. Enforce receipt accepted-quantity ceiling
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

  -- 9. Enforce authoritative invoice line quantity ceiling (always required under 022)
  SELECT coalesce(sum(a.allocated_qty), 0)
    INTO v_prev_inv_line_alloc
  FROM public.three_way_match_allocations a
  WHERE a.company_id = NEW.company_id
    AND a.invoice_id = NEW.invoice_id
    AND a.invoice_line_id = v_inv_line_id
    AND a.id IS DISTINCT FROM NEW.id;

  IF v_prev_inv_line_alloc + NEW.allocated_qty > v_inv_line_qty THEN
    RAISE EXCEPTION 'Allocated quantity exceeds invoice eligible line quantity'
      USING ERRCODE = 'P0001';
  END IF;

  -- 10. Atomically bind an unlinked invoice to this validated PO under the FOR UPDATE lock
  -- (AUD-021-02: prevents subsequent allocations of the same invoice to a conflicting PO).
  IF v_inv_po IS NULL THEN
    UPDATE public.invoices
    SET po_id = NEW.po_id,
        po_number = COALESCE(NULLIF(btrim(COALESCE(po_number, '')), ''), v_po_number)
    WHERE id = NEW.invoice_id
      AND company_id = NEW.company_id
      AND po_id IS NULL;
  END IF;

  NEW.created_by := COALESCE(auth.uid(), NEW.created_by);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_match_allocation() FROM PUBLIC, anon, authenticated;

-- Replace 12-arg signature with 13-arg signature accepting optional authoritative p_invoice_line_id
DROP FUNCTION IF EXISTS public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid);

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
  p_request_id uuid DEFAULT NULL,
  p_invoice_line_id uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_prior public.three_way_match_allocations%ROWTYPE;
  v_norm_sku text;
  v_norm_unit text;
  v_id uuid;
BEGIN
  IF NOT public.workspace_permitted(p_company_id) THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = '42501';
  END IF;

  v_norm_sku := upper(regexp_replace(btrim(COALESCE(p_line_sku, '')), '\s+', ' ', 'g'));
  v_norm_unit := upper(btrim(COALESCE(p_unit, '')));

  IF p_request_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('match_alloc:' || p_company_id::text || ':' || p_request_id::text));
    SELECT * INTO v_prior
    FROM public.three_way_match_allocations
    WHERE company_id = p_company_id AND request_id = p_request_id;
    IF FOUND THEN
      IF (
        v_prior.invoice_id, v_prior.po_id, v_prior.receipt_id,
        upper(regexp_replace(btrim(COALESCE(v_prior.line_sku, '')), '\s+', ' ', 'g')),
        upper(btrim(COALESCE(v_prior.unit, ''))),
        v_prior.allocated_qty,
        v_prior.unit_price, v_prior.tax_rate, v_prior.match_status,
        v_prior.match_version
      ) IS DISTINCT FROM (
        p_invoice_id, p_po_id, p_receipt_id,
        v_norm_sku, v_norm_unit, p_allocated_qty,
        p_unit_price, p_tax_rate, p_match_status,
        p_match_version
      ) OR (
        p_invoice_line_id IS NOT NULL AND p_invoice_line_id IS DISTINCT FROM v_prior.invoice_line_id
      ) THEN
        RAISE EXCEPTION 'Request conflict: request_id already used with different allocation parameters.'
          USING ERRCODE = '23505';
      END IF;
      RETURN v_prior.id;
    END IF;
  END IF;

  INSERT INTO public.three_way_match_allocations (
    company_id, invoice_id, po_id, receipt_id, invoice_line_id,
    line_sku, unit, allocated_qty, unit_price, tax_rate,
    match_status, rule_version, match_version, request_id, created_by
  )
  VALUES (
    p_company_id, p_invoice_id, p_po_id, p_receipt_id, p_invoice_line_id,
    p_line_sku, p_unit, p_allocated_qty, p_unit_price, p_tax_rate,
    p_match_status, 'decision-v3', p_match_version, p_request_id, auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid, uuid) TO authenticated;

COMMIT;
