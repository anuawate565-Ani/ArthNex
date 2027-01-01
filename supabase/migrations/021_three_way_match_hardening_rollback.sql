-- Safe rollback for Migration 021 (refuses if request_id/po_line_id history exists)
BEGIN;

LOCK TABLE public.three_way_match_allocations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.three_way_match_allocations WHERE request_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Rollback refused: idempotent request_id allocation records exist. Preserve history and use a forward repair.';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.allocate_three_way_match(uuid, uuid, uuid, uuid, text, text, numeric, numeric, numeric, text, integer, uuid);

GRANT INSERT ON public.three_way_match_allocations TO authenticated;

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

DROP INDEX IF EXISTS public.idx_match_alloc_company_invoice_line;
DROP INDEX IF EXISTS public.idx_match_alloc_company_request;
ALTER TABLE public.three_way_match_allocations
  DROP COLUMN IF EXISTS po_line_id,
  DROP COLUMN IF EXISTS request_id;

COMMIT;
