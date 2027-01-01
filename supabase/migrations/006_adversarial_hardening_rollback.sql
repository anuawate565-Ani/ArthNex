-- Rollback Script for Migration 006 (F-01, F-02, F-05, F-06, F-12)
-- WARNING: Review before running against any shared database:
-- - Preserves existing rows in all tables; restores single-column FK, prior trigger,
--   and authenticated UPDATE/DELETE privileges/policies on audit/evidence tables.
-- - Does NOT delete any newly created POs, invoices, audit events, or evidence rows.

BEGIN;

-- 1. Drop atomic RPCs (F-05)
DROP FUNCTION IF EXISTS public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric);
DROP FUNCTION IF EXISTS public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.create_purchase_order_atomic(uuid, uuid, text, date, integer, boolean, numeric, numeric, numeric, text, jsonb);

-- 2. Reverse F-12 indexes and constraints
DROP INDEX IF EXISTS public.uniq_invoice_discrepancies_active_po;
DROP INDEX IF EXISTS public.uniq_invoice_payments_confirmed_ref;
ALTER TABLE public.purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_total_math_chk;
ALTER TABLE public.invoice_line_items DROP CONSTRAINT IF EXISTS invoice_line_items_company_inv_line_key;
ALTER TABLE public.po_line_items DROP CONSTRAINT IF EXISTS po_line_items_company_po_line_key;

DROP INDEX IF EXISTS public.idx_invoice_discrepancies_company_inv;
DROP INDEX IF EXISTS public.idx_invoice_evidence_company_inv;
DROP INDEX IF EXISTS public.idx_invoice_audit_events_company_inv;
DROP INDEX IF EXISTS public.idx_invoice_payments_company_inv;
DROP INDEX IF EXISTS public.idx_invoice_line_items_company_inv;
DROP INDEX IF EXISTS public.idx_po_line_items_company_po;
DROP INDEX IF EXISTS public.idx_purchase_orders_company_vendor;

-- 3. Reverse F-06 append-only protections & hash checks
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_document_hash_format_chk;
ALTER TABLE public.invoice_evidence DROP CONSTRAINT IF EXISTS invoice_evidence_sha256_format_chk;

GRANT UPDATE, DELETE ON public.invoice_audit_events, public.invoice_evidence TO authenticated;

CREATE POLICY "invoice_audit_events_update_authenticated"
  ON public.invoice_audit_events FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_audit_events.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())))
  WITH CHECK (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_audit_events.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));

CREATE POLICY "invoice_audit_events_delete_authenticated"
  ON public.invoice_audit_events FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_audit_events.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));

CREATE POLICY "invoice_evidence_update_authenticated"
  ON public.invoice_evidence FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_evidence.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())))
  WITH CHECK (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_evidence.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));

CREATE POLICY "invoice_evidence_delete_authenticated"
  ON public.invoice_evidence FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = invoice_evidence.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));

-- 4. Reverse F-02 amount guard & payment trigger enhancement
DROP TRIGGER IF EXISTS trg_guard_invoice_amount_below_paid ON public.invoices;
DROP FUNCTION IF EXISTS public.guard_invoice_amount_below_paid();
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_paid_lte_amount_chk;

CREATE OR REPLACE FUNCTION public.sync_invoice_payment_ledger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_invoice_id uuid;
  v_invoice_amount numeric(14,2);
  v_total_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  v_invoice_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
  SELECT amount INTO v_invoice_amount FROM public.invoices WHERE id = v_invoice_id FOR UPDATE;
  IF v_invoice_amount IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  SELECT
    COALESCE(SUM(CASE WHEN status = 'Confirmed' THEN amount ELSE 0 END), 0),
    MAX(CASE WHEN status = 'Confirmed' THEN payment_date ELSE NULL END)
  INTO v_total_paid, v_latest_paid_date
  FROM public.invoice_payments WHERE invoice_id = v_invoice_id;
  IF v_total_paid > v_invoice_amount THEN
    RAISE EXCEPTION 'Payment overpayment rejected: confirmed payments (%) exceed invoice amount (%).', v_total_paid, v_invoice_amount USING ERRCODE = 'P0001';
  END IF;
  SELECT EXISTS (SELECT 1 FROM public.defect_objections d WHERE d.invoice_id = v_invoice_id AND d.resolved_date IS NULL) INTO v_has_open_objection;
  UPDATE public.invoices
  SET paid_amount = v_total_paid,
      status = CASE WHEN v_total_paid >= v_invoice_amount THEN 'Paid' WHEN v_has_open_objection THEN 'Disputed' ELSE 'Pending' END,
      paid_date = CASE WHEN v_total_paid >= v_invoice_amount THEN COALESCE(v_latest_paid_date, paid_date) ELSE NULL END
  WHERE id = v_invoice_id;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP FUNCTION IF EXISTS public.recalculate_invoice_payment_ledger(uuid);

-- 5. Reverse F-01 composite duplicate FK back to single-column FK
DROP INDEX IF EXISTS public.idx_invoices_company_duplicate_ref;
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_no_self_duplicate;
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_company_duplicate_fk;
ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_duplicate_of_invoice_id_fkey
  FOREIGN KEY (duplicate_of_invoice_id)
  REFERENCES public.invoices(id)
  ON DELETE SET NULL;

COMMIT;
