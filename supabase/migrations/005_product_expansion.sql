-- ArthNex Product Expansion Schema (Additive & Idempotent)
-- Adds Purchase Orders, PO & Invoice Line Items, Invoice Payments Ledger,
-- Audit Event Trail, Evidence Metadata, Discrepancy Findings, Duplicate Metadata,
-- and strictly tenant-scoped RLS + payment balance integrity triggers.
-- Leaves 001, 002, 003, and 004 intact.

BEGIN;

-- 1. Additive vendor columns
ALTER TABLE public.vendors
  ADD COLUMN IF NOT EXISTS gstin text;

CREATE INDEX IF NOT EXISTS idx_vendors_company_lower_name
  ON public.vendors (company_id, lower(name));

-- 2. Purchase Orders
CREATE TABLE IF NOT EXISTS public.purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  vendor_id uuid NOT NULL,
  po_number text NOT NULL,
  po_date date NOT NULL,
  expected_delivery_date date,
  agreed_credit_days integer CHECK (
    agreed_credit_days IS NULL OR (agreed_credit_days >= 0 AND agreed_credit_days <= 365)
  ),
  has_written_agreement boolean NOT NULL DEFAULT true,
  currency text NOT NULL DEFAULT 'INR',
  subtotal numeric(14,2) NOT NULL CHECK (subtotal >= 0),
  tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount numeric(14,2) NOT NULL CHECK (total_amount > 0),
  status text NOT NULL DEFAULT 'Open' CHECK (
    status IN ('Open', 'Partially_Billed', 'Closed', 'Cancelled')
  ),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, po_number),
  FOREIGN KEY (company_id, vendor_id)
    REFERENCES public.vendors(company_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.po_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  po_id uuid NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1),
  description text NOT NULL,
  sku text,
  quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
  unit text DEFAULT 'NOS',
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(6,3) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  line_total numeric(14,2) NOT NULL CHECK (line_total >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, po_id)
    REFERENCES public.purchase_orders(company_id, id) ON DELETE CASCADE
);

-- 3. Additive invoice columns for PO links, tax/subtotal breakdown, duplicate tracking,
-- raw parser metadata, and partial payment balance tracking
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS po_id uuid,
  ADD COLUMN IF NOT EXISTS po_number text,
  ADD COLUMN IF NOT EXISTS subtotal numeric(14,2),
  ADD COLUMN IF NOT EXISTS tax_amount numeric(14,2),
  ADD COLUMN IF NOT EXISTS discount_amount numeric(14,2),
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS credit_term_basis text DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS raw_amount_input text,
  ADD COLUMN IF NOT EXISTS raw_date_input text,
  ADD COLUMN IF NOT EXISTS raw_credit_term_input text,
  ADD COLUMN IF NOT EXISTS document_hash text,
  ADD COLUMN IF NOT EXISTS duplicate_status text NOT NULL DEFAULT 'none' CHECK (
    duplicate_status IN ('none', 'suspected', 'confirmed_duplicate', 'confirmed_distinct')
  ),
  ADD COLUMN IF NOT EXISTS duplicate_of_invoice_id uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS po_match_status text NOT NULL DEFAULT 'unmatched' CHECK (
    po_match_status IN ('unmatched', 'matched', 'partial_mismatch', 'mismatch')
  ),
  ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'invoices_company_po_fk'
      AND conrelid = 'public.invoices'::regclass
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_company_po_fk
      FOREIGN KEY (company_id, po_id)
      REFERENCES public.purchase_orders(company_id, id)
      ON DELETE SET NULL (po_id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_invoices_company_doc_hash
  ON public.invoices (company_id, document_hash)
  WHERE document_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_company_vendor_num
  ON public.invoices (company_id, vendor_id, lower(invoice_number));

-- 4. Invoice Line Items
CREATE TABLE IF NOT EXISTS public.invoice_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1),
  description text NOT NULL,
  sku text,
  quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
  unit text DEFAULT 'NOS',
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_rate numeric(6,3) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  line_total numeric(14,2) NOT NULL CHECK (line_total >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE
);

-- 5. Invoice Payments Ledger (supports partial & full payments, prevents overpayment)
CREATE TABLE IF NOT EXISTS public.invoice_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  payment_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_mode text NOT NULL DEFAULT 'NEFT' CHECK (
    payment_mode IN ('NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque', 'Bank_Transfer', 'Other')
  ),
  reference_number text,
  status text NOT NULL DEFAULT 'Confirmed' CHECK (
    status IN ('Confirmed', 'Reversed', 'Pending')
  ),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE
);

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
  v_current_status text;
BEGIN
  v_invoice_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;

  SELECT amount, status
  INTO v_invoice_amount, v_current_status
  FROM public.invoices
  WHERE id = v_invoice_id
  FOR UPDATE;

  IF v_invoice_amount IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'Confirmed' THEN amount ELSE 0 END), 0),
    MAX(CASE WHEN status = 'Confirmed' THEN payment_date ELSE NULL END)
  INTO v_total_paid, v_latest_paid_date
  FROM public.invoice_payments
  WHERE invoice_id = v_invoice_id;

  IF v_total_paid > v_invoice_amount THEN
    RAISE EXCEPTION
      'Payment overpayment rejected: confirmed payments (%) exceed invoice amount (%).',
      v_total_paid, v_invoice_amount
      USING ERRCODE = 'P0001';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.defect_objections d
    WHERE d.invoice_id = v_invoice_id
      AND d.resolved_date IS NULL
  ) INTO v_has_open_objection;

  UPDATE public.invoices
  SET
    paid_amount = v_total_paid,
    status = CASE
      WHEN v_total_paid >= v_invoice_amount THEN 'Paid'
      WHEN v_has_open_objection THEN 'Disputed'
      ELSE 'Pending'
    END,
    paid_date = CASE
      WHEN v_total_paid >= v_invoice_amount THEN COALESCE(v_latest_paid_date, paid_date)
      ELSE NULL
    END
  WHERE id = v_invoice_id;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_invoice_payment_ledger ON public.invoice_payments;

CREATE TRIGGER trg_sync_invoice_payment_ledger
AFTER INSERT OR UPDATE OR DELETE ON public.invoice_payments
FOR EACH ROW
EXECUTE FUNCTION public.sync_invoice_payment_ledger();

-- 6. Audit History Events
CREATE TABLE IF NOT EXISTS public.invoice_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  event_type text NOT NULL,
  actor_type text NOT NULL DEFAULT 'user' CHECK (
    actor_type IN ('user', 'system', 'ai_extraction', 'cron')
  ),
  summary text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE
);

-- 7. Invoice Evidence / Supporting Document Records
CREATE TABLE IF NOT EXISTS public.invoice_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  evidence_type text NOT NULL CHECK (
    evidence_type IN (
      'invoice_document',
      'purchase_order',
      'delivery_proof',
      'defect_notice',
      'payment_receipt',
      'udyam_certificate',
      'other'
    )
  ),
  file_name text,
  mime_type text,
  file_size_bytes integer CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  sha256_hash text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE
);

-- 8. Explainable Discrepancies & Financial Anomalies
CREATE TABLE IF NOT EXISTS public.invoice_discrepancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  category text NOT NULL CHECK (
    category IN (
      'po_mismatch',
      'math_error',
      'tax_mismatch',
      'duplicate_invoice',
      'price_anomaly',
      'credit_term_conflict',
      'udyam_compliance',
      'overpayment_risk'
    )
  ),
  severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  title text NOT NULL,
  explanation text NOT NULL,
  expected_value text,
  actual_value text,
  status text NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'acknowledged', 'resolved', 'dismissed')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  FOREIGN KEY (company_id, invoice_id)
    REFERENCES public.invoices(company_id, id) ON DELETE CASCADE
);

-- 9. Strict Row Level Security & Least-Privilege Grants for New Tables
DO $$
DECLARE
  t text;
  new_tables text[] := ARRAY[
    'purchase_orders',
    'po_line_items',
    'invoice_line_items',
    'invoice_payments',
    'invoice_audit_events',
    'invoice_evidence',
    'invoice_discrepancies'
  ];
BEGIN
  FOREACH t IN ARRAY new_tables
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated;', t);
    EXECUTE format('GRANT SELECT ON public.%I TO anon;', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated;', t);

    EXECUTE format('DROP POLICY IF EXISTS "%s_select_anon_demo" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_select_anon_demo" ON public.%I FOR SELECT TO anon USING (company_id = ''00000000-0000-0000-0000-000000000001''::uuid);',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_select_authenticated" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_select_authenticated" ON public.%I FOR SELECT TO authenticated USING (company_id = ''00000000-0000-0000-0000-000000000001''::uuid OR EXISTS (SELECT 1 FROM public.companies c WHERE c.id = %I.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));',
      t, t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_insert_authenticated" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_insert_authenticated" ON public.%I FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = %I.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));',
      t, t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_update_authenticated" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_update_authenticated" ON public.%I FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = %I.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid()))) WITH CHECK (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = %I.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));',
      t, t, t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_delete_authenticated" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_delete_authenticated" ON public.%I FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.companies c WHERE c.id = %I.company_id AND c.owner_id IS NOT NULL AND c.owner_id = (SELECT auth.uid())));',
      t, t, t
    );
  END LOOP;
END
$$;

-- 10. Seed Rich Synthetic Demo Data (Purchase Orders, Line Items, Partial Payment on Exempt Invoice,
-- Audit Events, Evidence, Discrepancies)
INSERT INTO public.purchase_orders (
  id, company_id, vendor_id, po_number, po_date, expected_delivery_date,
  agreed_credit_days, has_written_agreement, subtotal, tax_amount, total_amount, status, notes
) VALUES
  (
    '40000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    '10000000-0000-0000-0000-000000000001',
    'PO-2027-0101',
    '2027-01-25',
    '2027-02-10',
    45,
    true,
    1016949.15,
    183050.85,
    1200000.00,
    'Closed',
    'Precision Die-Casting Tooling Assembly (Net 45)'
  ),
  (
    '40000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    '10000000-0000-0000-0000-000000000002',
    'PO-2027-0102',
    '2027-02-01',
    '2027-02-13',
    90,
    true,
    508474.58,
    91525.42,
    600000.00,
    'Partially_Billed',
    'Industrial Export Crates (Billed at 650,000 vs PO 600,000 — under review)'
  ),
  (
    '40000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000001',
    '10000000-0000-0000-0000-000000000003',
    'PO-2027-0103',
    '2027-03-01',
    '2027-03-18',
    45,
    true,
    440677.97,
    79322.03,
    520000.00,
    'Closed',
    'CNC Machined Shafts Lot #19'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.po_line_items (
  id, company_id, po_id, line_number, description, sku, quantity, unit, unit_price, tax_rate, line_total
) VALUES
  (
    '41000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000001',
    1,
    'Precision Carbide Stamping Die Set',
    'DIE-8840',
    10,
    'SET',
    101694.92,
    18.0,
    1200000.00
  ),
  (
    '41000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000002',
    1,
    'ISPM-15 Heavy Timber Packaging Crates',
    'PKG-402',
    500,
    'NOS',
    1016.95,
    18.0,
    600000.00
  ),
  (
    '41000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000003',
    1,
    'Alloy Steel CNC Spindle Shafts',
    'SHF-190',
    200,
    'NOS',
    2203.39,
    18.0,
    520000.00
  )
ON CONFLICT (id) DO NOTHING;

UPDATE public.invoices
SET
  po_id = CASE id
    WHEN '20000000-0000-0000-0000-000000000001' THEN '40000000-0000-0000-0000-000000000001'::uuid
    WHEN '20000000-0000-0000-0000-000000000002' THEN '40000000-0000-0000-0000-000000000002'::uuid
    WHEN '20000000-0000-0000-0000-000000000003' THEN '40000000-0000-0000-0000-000000000003'::uuid
    ELSE po_id
  END,
  po_number = CASE id
    WHEN '20000000-0000-0000-0000-000000000001' THEN 'PO-2027-0101'
    WHEN '20000000-0000-0000-0000-000000000002' THEN 'PO-2027-0102'
    WHEN '20000000-0000-0000-0000-000000000003' THEN 'PO-2027-0103'
    ELSE po_number
  END,
  po_match_status = CASE id
    WHEN '20000000-0000-0000-0000-000000000001' THEN 'matched'
    WHEN '20000000-0000-0000-0000-000000000002' THEN 'mismatch'
    WHEN '20000000-0000-0000-0000-000000000003' THEN 'matched'
    ELSE po_match_status
  END,
  credit_term_basis = 'delivery'
WHERE company_id = '00000000-0000-0000-0000-000000000001'
  AND po_match_status = 'unmatched';

INSERT INTO public.invoice_line_items (
  id, company_id, invoice_id, line_number, description, sku, quantity, unit, unit_price, discount_amount, tax_rate, line_total
) VALUES
  (
    '51000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000001',
    1,
    'Precision Carbide Stamping Die Set',
    'DIE-8840',
    10,
    'SET',
    101694.92,
    0,
    18.0,
    1200000.00
  ),
  (
    '51000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000002',
    1,
    'ISPM-15 Heavy Timber Packaging Crates',
    'PKG-402',
    520,
    'NOS',
    1059.32,
    0,
    18.0,
    650000.00
  ),
  (
    '51000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000003',
    1,
    'Alloy Steel CNC Spindle Shafts',
    'SHF-190',
    200,
    'NOS',
    2203.39,
    0,
    18.0,
    520000.00
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.invoice_payments (
  id, company_id, invoice_id, payment_date, amount, payment_mode, reference_number, status, notes
) VALUES (
  '61000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000005',
  '2027-03-10',
  150000.00,
  'NEFT',
  'NEFT-BHF-77412',
  'Confirmed',
  'Partial advance settlement against BHF-2027-0915 (Medium enterprise)'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.invoice_discrepancies (
  id, company_id, invoice_id, category, severity, title, explanation, expected_value, actual_value, status
) VALUES (
  '71000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000002',
  'po_mismatch',
  'high',
  'Invoice total exceeds PO-2027-0102 by ₹50,000',
  'PO-2027-0102 authorized 500 crates for ₹6,00,000, whereas KAV-2027-0402 bills 520 crates at ₹6,50,000 (unit price variance +4.17%) and states Net-90 credit terms overridden to 45d by Sec. 15.',
  '₹6,00,000.00 (500 NOS)',
  '₹6,50,000.00 (520 NOS)',
  'open'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.invoice_audit_events (
  id, company_id, invoice_id, event_type, actor_type, summary, details
) VALUES
  (
    '81000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000002',
    'po_matched_mismatch',
    'system',
    'Matched against PO-2027-0102 with ₹50,000 amount & +20 quantity variance',
    '{"poNumber":"PO-2027-0102","varianceAmount":50000}'::jsonb
  ),
  (
    '81000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000004',
    'defect_objection_logged',
    'user',
    'Written Sec. 2(b) defect objection logged on 2027-03-11',
    '{"objectionDate":"2027-03-11"}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.invoice_evidence (
  id, company_id, invoice_id, evidence_type, file_name, mime_type, notes
) VALUES (
  '91000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001',
  '20000000-0000-0000-0000-000000000004',
  'defect_notice',
  'SHR-2027-0309-inspection-report.pdf',
  'application/pdf',
  'QA dimensional inspection note within Sec. 2(b) 15-day window'
)
ON CONFLICT (id) DO NOTHING;

-- 11. Extend seed_judge_sandbox() so sandboxes clone POs, line items, payments, audit events,
-- evidence, and discrepancies from the demo template cleanly
CREATE OR REPLACE FUNCTION public.seed_judge_sandbox()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_demo_company_id CONSTANT uuid := '00000000-0000-0000-0000-000000000001'::uuid;
  v_sandbox_company_id uuid;
  v_vendor_rec record;
  v_po_rec record;
  v_po_line record;
  v_inv_rec record;
  v_inv_line record;
  v_obj_rec record;
  v_pay_rec record;
  v_evt_rec record;
  v_evd_rec record;
  v_disc_rec record;
  v_new_vendor_id uuid;
  v_new_po_id uuid;
  v_new_invoice_id uuid;
  v_mapped_po_id uuid;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to seed judge sandbox.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(v_uid::text));

  SELECT id
  INTO v_sandbox_company_id
  FROM public.companies
  WHERE owner_id = v_uid
    AND is_sandbox = true
  LIMIT 1;

  IF v_sandbox_company_id IS NOT NULL THEN
    RETURN v_sandbox_company_id;
  END IF;

  INSERT INTO public.companies (
    owner_id,
    is_sandbox,
    name,
    tax_regime,
    tax_slab_rate,
    available_cash_budget,
    rbi_bank_rate_override
  )
  SELECT
    v_uid,
    true,
    'Sahyadri Auto Components Pvt. Ltd. (Judge Sandbox)',
    c.tax_regime,
    c.tax_slab_rate,
    c.available_cash_budget,
    c.rbi_bank_rate_override
  FROM public.companies c
  WHERE c.id = v_demo_company_id
  RETURNING id INTO v_sandbox_company_id;

  IF v_sandbox_company_id IS NULL THEN
    INSERT INTO public.companies (
      owner_id,
      is_sandbox,
      name,
      tax_regime,
      tax_slab_rate,
      available_cash_budget
    )
    VALUES (
      v_uid,
      true,
      'Sahyadri Auto Components Pvt. Ltd. (Judge Sandbox)',
      'ITA_2025_37_2_G',
      25.168,
      1300000.00
    )
    RETURNING id INTO v_sandbox_company_id;
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS _po_map (
    old_id uuid PRIMARY KEY,
    new_id uuid NOT NULL
  ) ON COMMIT DROP;
  DELETE FROM _po_map WHERE old_id IS NOT NULL;

  FOR v_vendor_rec IN
    SELECT *
    FROM public.vendors
    WHERE company_id = v_demo_company_id
    ORDER BY created_at, id
  LOOP
    INSERT INTO public.vendors (
      company_id,
      name,
      udyam_number,
      udyam_registration_date,
      gstin,
      enterprise_tier,
      activity_type,
      supplier_eligibility_status,
      eligibility_reason,
      eligibility_source,
      eligibility_verified_at
    )
    VALUES (
      v_sandbox_company_id,
      v_vendor_rec.name,
      v_vendor_rec.udyam_number,
      v_vendor_rec.udyam_registration_date,
      v_vendor_rec.gstin,
      v_vendor_rec.enterprise_tier,
      v_vendor_rec.activity_type,
      v_vendor_rec.supplier_eligibility_status,
      v_vendor_rec.eligibility_reason,
      v_vendor_rec.eligibility_source,
      v_vendor_rec.eligibility_verified_at
    )
    RETURNING id INTO v_new_vendor_id;

    -- Clone POs for this vendor
    FOR v_po_rec IN
      SELECT *
      FROM public.purchase_orders
      WHERE company_id = v_demo_company_id
        AND vendor_id = v_vendor_rec.id
      ORDER BY created_at, id
    LOOP
      INSERT INTO public.purchase_orders (
        company_id, vendor_id, po_number, po_date, expected_delivery_date,
        agreed_credit_days, has_written_agreement, currency,
        subtotal, tax_amount, total_amount, status, notes
      )
      VALUES (
        v_sandbox_company_id, v_new_vendor_id, v_po_rec.po_number, v_po_rec.po_date,
        v_po_rec.expected_delivery_date, v_po_rec.agreed_credit_days,
        v_po_rec.has_written_agreement, v_po_rec.currency,
        v_po_rec.subtotal, v_po_rec.tax_amount, v_po_rec.total_amount,
        v_po_rec.status, v_po_rec.notes
      )
      RETURNING id INTO v_new_po_id;

      INSERT INTO _po_map (old_id, new_id) VALUES (v_po_rec.id, v_new_po_id);

      FOR v_po_line IN
        SELECT *
        FROM public.po_line_items
        WHERE company_id = v_demo_company_id
          AND po_id = v_po_rec.id
        ORDER BY line_number, id
      LOOP
        INSERT INTO public.po_line_items (
          company_id, po_id, line_number, description, sku,
          quantity, unit, unit_price, tax_rate, line_total
        )
        VALUES (
          v_sandbox_company_id, v_new_po_id, v_po_line.line_number, v_po_line.description,
          v_po_line.sku, v_po_line.quantity, v_po_line.unit,
          v_po_line.unit_price, v_po_line.tax_rate, v_po_line.line_total
        );
      END LOOP;
    END LOOP;

    -- Clone Invoices for this vendor
    FOR v_inv_rec IN
      SELECT *
      FROM public.invoices
      WHERE company_id = v_demo_company_id
        AND vendor_id = v_vendor_rec.id
      ORDER BY created_at, id
    LOOP
      v_mapped_po_id := NULL;
      IF v_inv_rec.po_id IS NOT NULL THEN
        SELECT new_id INTO v_mapped_po_id FROM _po_map WHERE old_id = v_inv_rec.po_id;
      END IF;

      INSERT INTO public.invoices (
        company_id, vendor_id, po_id, po_number, invoice_number, amount,
        subtotal, tax_amount, discount_amount, currency,
        delivery_date, has_written_agreement, agreed_credit_days,
        credit_term_basis, status, paid_date, po_match_status, duplicate_status
      )
      VALUES (
        v_sandbox_company_id, v_new_vendor_id, v_mapped_po_id, v_inv_rec.po_number,
        v_inv_rec.invoice_number, v_inv_rec.amount, v_inv_rec.subtotal,
        v_inv_rec.tax_amount, v_inv_rec.discount_amount, v_inv_rec.currency,
        v_inv_rec.delivery_date, v_inv_rec.has_written_agreement,
        v_inv_rec.agreed_credit_days, v_inv_rec.credit_term_basis,
        CASE WHEN v_inv_rec.status = 'Paid' THEN 'Paid' ELSE 'Pending' END,
        v_inv_rec.paid_date, v_inv_rec.po_match_status, v_inv_rec.duplicate_status
      )
      RETURNING id INTO v_new_invoice_id;

      FOR v_inv_line IN
        SELECT * FROM public.invoice_line_items
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY line_number, id
      LOOP
        INSERT INTO public.invoice_line_items (
          company_id, invoice_id, line_number, description, sku,
          quantity, unit, unit_price, discount_amount, tax_rate, line_total
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_inv_line.line_number,
          v_inv_line.description, v_inv_line.sku, v_inv_line.quantity,
          v_inv_line.unit, v_inv_line.unit_price, v_inv_line.discount_amount,
          v_inv_line.tax_rate, v_inv_line.line_total
        );
      END LOOP;

      FOR v_obj_rec IN
        SELECT * FROM public.defect_objections
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.defect_objections (
          company_id, invoice_id, objection_date, reason, resolved_date
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_obj_rec.objection_date,
          v_obj_rec.reason, v_obj_rec.resolved_date
        );
      END LOOP;

      FOR v_pay_rec IN
        SELECT * FROM public.invoice_payments
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY payment_date, id
      LOOP
        INSERT INTO public.invoice_payments (
          company_id, invoice_id, payment_date, amount, payment_mode,
          reference_number, status, notes
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_pay_rec.payment_date,
          v_pay_rec.amount, v_pay_rec.payment_mode, v_pay_rec.reference_number,
          v_pay_rec.status, v_pay_rec.notes
        );
      END LOOP;

      FOR v_disc_rec IN
        SELECT * FROM public.invoice_discrepancies
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_discrepancies (
          company_id, invoice_id, category, severity, title,
          explanation, expected_value, actual_value, status, resolved_at
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_disc_rec.category,
          v_disc_rec.severity, v_disc_rec.title, v_disc_rec.explanation,
          v_disc_rec.expected_value, v_disc_rec.actual_value, v_disc_rec.status,
          v_disc_rec.resolved_at
        );
      END LOOP;

      FOR v_evt_rec IN
        SELECT * FROM public.invoice_audit_events
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_audit_events (
          company_id, invoice_id, event_type, actor_type, summary, details
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_evt_rec.event_type,
          v_evt_rec.actor_type, v_evt_rec.summary, v_evt_rec.details
        );
      END LOOP;

      FOR v_evd_rec IN
        SELECT * FROM public.invoice_evidence
        WHERE company_id = v_demo_company_id AND invoice_id = v_inv_rec.id
        ORDER BY created_at, id
      LOOP
        INSERT INTO public.invoice_evidence (
          company_id, invoice_id, evidence_type, file_name,
          mime_type, file_size_bytes, sha256_hash, notes
        )
        VALUES (
          v_sandbox_company_id, v_new_invoice_id, v_evd_rec.evidence_type,
          v_evd_rec.file_name, v_evd_rec.mime_type, v_evd_rec.file_size_bytes,
          v_evd_rec.sha256_hash, v_evd_rec.notes
        );
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN v_sandbox_company_id;
END;
$$;

COMMIT;
