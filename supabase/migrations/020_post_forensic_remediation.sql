-- Post-Forensic Audit Remediation (Migration 020):
--   FEAT-001: Durable, versioned, concurrency-safe 3-way match allocations (Invoice + PO + GRN).
--   UI-001:   Supporting index for server-side workspace_audit search & cursor pagination.
--
-- Forward-only, transactional migration. Leaves migrations 001–019 untouched.

BEGIN;

-- 1. Durable 3-way match allocations table
CREATE TABLE public.three_way_match_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  po_id uuid NOT NULL,
  receipt_id uuid NOT NULL REFERENCES public.goods_receipts(id) ON DELETE CASCADE,
  line_sku text,
  unit text,
  allocated_qty numeric(14,4) NOT NULL CHECK (allocated_qty > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(6,3) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  match_status text NOT NULL CHECK (match_status IN ('Matched', 'Partially Matched', 'Mismatch')),
  rule_version text NOT NULL DEFAULT 'decision-v2',
  match_version integer NOT NULL DEFAULT 1 CHECK (match_version >= 1),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, po_id)
    REFERENCES public.purchase_orders(company_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_match_alloc_company_invoice
  ON public.three_way_match_allocations (company_id, invoice_id);
CREATE INDEX idx_match_alloc_company_receipt
  ON public.three_way_match_allocations (company_id, receipt_id);

-- 2. Supporting index for server-side audit search & stable cursor pagination (UI-001)
CREATE INDEX idx_workspace_audit_filter_cursor
  ON public.workspace_audit (company_id, entity, action, recorded_at DESC, id DESC);

-- 3. Concurrency-safe allocation guard (SECURITY DEFINER so it can lock goods_receipts FOR UPDATE
--    without granting direct UPDATE privilege on goods_receipts to authenticated users)
CREATE OR REPLACE FUNCTION public.guard_match_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_receipt_company uuid;
  v_receipt_po uuid;
  v_accepted numeric;
  v_prev_alloc numeric;
  v_inv_vendor uuid;
  v_inv_dup text;
  v_po_vendor uuid;
BEGIN
  SELECT gr.company_id, gr.po_id, gr.accepted
    INTO STRICT v_receipt_company, v_receipt_po, v_accepted
  FROM public.goods_receipts gr
  WHERE gr.id = NEW.receipt_id
  FOR UPDATE;

  IF v_receipt_company IS DISTINCT FROM NEW.company_id OR v_receipt_po IS DISTINCT FROM NEW.po_id THEN
    RAISE EXCEPTION 'Receipt does not belong to the specified workspace and purchase order.'
      USING ERRCODE = '23503';
  END IF;

  SELECT i.vendor_id, i.duplicate_status
    INTO STRICT v_inv_vendor, v_inv_dup
  FROM public.invoices i
  WHERE i.id = NEW.invoice_id AND i.company_id = NEW.company_id;

  SELECT po.vendor_id
    INTO STRICT v_po_vendor
  FROM public.purchase_orders po
  WHERE po.id = NEW.po_id AND po.company_id = NEW.company_id;

  IF v_inv_vendor IS DISTINCT FROM v_po_vendor THEN
    RAISE EXCEPTION 'Cross-vendor three-way match allocation is not permitted.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_inv_dup = 'confirmed_duplicate' THEN
    RAISE EXCEPTION 'Confirmed duplicate invoices cannot allocate accepted receipt quantities.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT coalesce(sum(a.allocated_qty), 0)
    INTO v_prev_alloc
  FROM public.three_way_match_allocations a
  WHERE a.receipt_id = NEW.receipt_id
    AND a.company_id = NEW.company_id
    AND a.id IS DISTINCT FROM NEW.id;

  IF v_prev_alloc + NEW.allocated_qty > v_accepted THEN
    RAISE EXCEPTION 'Allocated quantity exceeds accepted receipt quantity'
      USING ERRCODE = 'P0001';
  END IF;

  NEW.created_by := COALESCE(auth.uid(), NEW.created_by);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_match_allocation() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_guard_match_allocation
  BEFORE INSERT OR UPDATE ON public.three_way_match_allocations
  FOR EACH ROW EXECUTE FUNCTION public.guard_match_allocation();

-- 4. Reuse workspace_audit trigger from migration 019 for consequential match decisions
CREATE TRIGGER capture_business_event
  AFTER INSERT OR UPDATE OR DELETE ON public.three_way_match_allocations
  FOR EACH ROW EXECUTE FUNCTION public.capture_business_event();

-- 5. RLS & least-privilege grants
ALTER TABLE public.three_way_match_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.three_way_match_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.three_way_match_allocations TO authenticated;

CREATE POLICY owner_access ON public.three_way_match_allocations
  TO authenticated
  USING (public.workspace_permitted(company_id))
  WITH CHECK (public.workspace_permitted(company_id));

-- 6. Atomic invoker RPC for durable allocation recording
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
  p_match_version integer DEFAULT 1
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF NOT public.workspace_permitted(p_company_id) THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.three_way_match_allocations (
    company_id, invoice_id, po_id, receipt_id,
    line_sku, unit, allocated_qty, unit_price, tax_rate,
    match_status, match_version, created_by
  )
  VALUES (
    p_company_id, p_invoice_id, p_po_id, p_receipt_id,
    p_line_sku, p_unit, p_allocated_qty, p_unit_price, p_tax_rate,
    p_match_status, p_match_version, auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer) TO authenticated;

COMMIT;
