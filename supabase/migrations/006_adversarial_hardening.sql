-- Corrective Migration 006: Adversarial Audit Hardening (F-01, F-02, F-05, F-06, F-12)
-- Additive & idempotent hardening on top of 001..005.
-- Companion rollback script: supabase/migrations/006_adversarial_hardening_rollback.sql

BEGIN;

-- =========================================================================
-- 1. PRE-FLIGHT DATA INTEGRITY CHECKS (Never silently discard or mutate data)
-- =========================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.invoices i
    LEFT JOIN public.invoices ref ON ref.id = i.duplicate_of_invoice_id
    WHERE i.duplicate_of_invoice_id IS NOT NULL
      AND (ref.id IS NULL OR ref.company_id IS DISTINCT FROM i.company_id OR i.duplicate_of_invoice_id = i.id)
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-01): invalid or cross-tenant duplicate_of_invoice_id rows detected.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.invoices WHERE paid_amount > amount
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-02): invoices exist with paid_amount > amount.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.po_line_items
    GROUP BY company_id, po_id, line_number
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-12): duplicate (company_id, po_id, line_number) in po_line_items.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.invoice_line_items
    GROUP BY company_id, invoice_id, line_number
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-12): duplicate (company_id, invoice_id, line_number) in invoice_line_items.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.invoice_payments
    WHERE status = 'Confirmed'
      AND reference_number IS NOT NULL
      AND btrim(reference_number) <> ''
    GROUP BY company_id, invoice_id, lower(btrim(reference_number))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-12): duplicate confirmed payment reference numbers exist.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.purchase_orders
    WHERE abs((subtotal + tax_amount) - total_amount) > 0.05
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-12): purchase_orders rows violate subtotal + tax_amount = total_amount.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.invoices WHERE document_hash IS NOT NULL AND document_hash !~ '^[0-9a-fA-F]{64}$'
  ) OR EXISTS (
    SELECT 1 FROM public.invoice_evidence WHERE sha256_hash IS NOT NULL AND sha256_hash !~ '^[0-9a-fA-F]{64}$'
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (F-06): invalid non-64-hex SHA-256 hashes exist.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.invoice_discrepancies
    WHERE category = 'po_mismatch'
      AND status IN ('open', 'acknowledged')
    GROUP BY company_id, invoice_id, category, title, COALESCE(expected_value, ''), COALESCE(actual_value, '')
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed (Finding 2): duplicate active po_mismatch discrepancies exist.';
  END IF;
END
$$;

-- =========================================================================
-- 2. F-01: Composite Tenant-Scoped FK on invoices.duplicate_of_invoice_id
-- =========================================================================
ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_duplicate_of_invoice_id_fkey;

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_company_duplicate_fk;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_company_duplicate_fk
  FOREIGN KEY (company_id, duplicate_of_invoice_id)
  REFERENCES public.invoices(company_id, id)
  ON DELETE SET NULL (duplicate_of_invoice_id);

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_no_self_duplicate;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_no_self_duplicate
  CHECK (duplicate_of_invoice_id IS NULL OR duplicate_of_invoice_id <> id);

CREATE INDEX IF NOT EXISTS idx_invoices_company_duplicate_ref
  ON public.invoices (company_id, duplicate_of_invoice_id)
  WHERE duplicate_of_invoice_id IS NOT NULL;

-- =========================================================================
-- 3. F-02: Payment Ledger Recalculation Across Old/New Invoices & Amount Guard
-- =========================================================================
ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_paid_lte_amount_chk;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_paid_lte_amount_chk
  CHECK (paid_amount <= amount);

CREATE OR REPLACE FUNCTION public.recalculate_invoice_payment_ledger(p_invoice_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_invoice_amount numeric(14,2);
  v_total_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  IF p_invoice_id IS NULL THEN
    RETURN;
  END IF;

  SELECT amount
  INTO v_invoice_amount
  FROM public.invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF v_invoice_amount IS NULL THEN
    RETURN;
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'Confirmed' THEN amount ELSE 0 END), 0),
    MAX(CASE WHEN status = 'Confirmed' THEN payment_date ELSE NULL END)
  INTO v_total_paid, v_latest_paid_date
  FROM public.invoice_payments
  WHERE invoice_id = p_invoice_id;

  IF v_total_paid > v_invoice_amount THEN
    RAISE EXCEPTION
      'Payment overpayment rejected: confirmed payments (%) exceed invoice amount (%).',
      v_total_paid, v_invoice_amount
      USING ERRCODE = 'P0001';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.defect_objections d
    WHERE d.invoice_id = p_invoice_id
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
  WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_invoice_payment_ledger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_first_id uuid;
  v_second_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION
      'Payment company_id is immutable and cannot be transferred across tenants.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.invoice_id IS DISTINCT FROM NEW.invoice_id THEN
    -- Deterministic lock/update order prevents deadlocks across concurrent invoice moves
    IF OLD.invoice_id::text < NEW.invoice_id::text THEN
      v_first_id := OLD.invoice_id;
      v_second_id := NEW.invoice_id;
    ELSE
      v_first_id := NEW.invoice_id;
      v_second_id := OLD.invoice_id;
    END IF;
    PERFORM public.recalculate_invoice_payment_ledger(v_first_id);
    PERFORM public.recalculate_invoice_payment_ledger(v_second_id);
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recalculate_invoice_payment_ledger(OLD.invoice_id);
    RETURN OLD;
  END IF;

  PERFORM public.recalculate_invoice_payment_ledger(NEW.invoice_id);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_invoice_amount_below_paid()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_confirmed_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  IF NEW.amount IS NOT DISTINCT FROM OLD.amount THEN
    RETURN NEW;
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'Confirmed' THEN amount ELSE 0 END), 0),
    MAX(CASE WHEN status = 'Confirmed' THEN payment_date ELSE NULL END)
  INTO v_confirmed_paid, v_latest_paid_date
  FROM public.invoice_payments
  WHERE invoice_id = NEW.id;

  IF NEW.amount < v_confirmed_paid THEN
    RAISE EXCEPTION
      'Cannot reduce invoice amount (%) below confirmed payments (%).',
      NEW.amount, v_confirmed_paid
      USING ERRCODE = 'P0001';
  END IF;

  NEW.paid_amount := v_confirmed_paid;
  SELECT EXISTS (
    SELECT 1
    FROM public.defect_objections d
    WHERE d.invoice_id = NEW.id
      AND d.resolved_date IS NULL
  ) INTO v_has_open_objection;

  IF v_confirmed_paid >= NEW.amount THEN
    NEW.status := 'Paid';
    NEW.paid_date := COALESCE(v_latest_paid_date, NEW.paid_date);
  ELSIF v_confirmed_paid > 0 OR OLD.status = 'Paid' THEN
    NEW.status := CASE WHEN v_has_open_objection THEN 'Disputed' ELSE 'Pending' END;
    NEW.paid_date := NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_invoice_amount_below_paid ON public.invoices;

CREATE TRIGGER trg_guard_invoice_amount_below_paid
BEFORE UPDATE OF amount ON public.invoices
FOR EACH ROW
EXECUTE FUNCTION public.guard_invoice_amount_below_paid();

-- =========================================================================
-- 4. F-06: Append-Only Audit History & Evidence + SHA-256 Format Validation
-- =========================================================================
REVOKE UPDATE, DELETE ON public.invoice_audit_events, public.invoice_evidence FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "invoice_audit_events_update_authenticated" ON public.invoice_audit_events;
DROP POLICY IF EXISTS "invoice_audit_events_delete_authenticated" ON public.invoice_audit_events;
DROP POLICY IF EXISTS "invoice_evidence_update_authenticated" ON public.invoice_evidence;
DROP POLICY IF EXISTS "invoice_evidence_delete_authenticated" ON public.invoice_evidence;

ALTER TABLE public.invoice_evidence
  DROP CONSTRAINT IF EXISTS invoice_evidence_sha256_format_chk;

ALTER TABLE public.invoice_evidence
  ADD CONSTRAINT invoice_evidence_sha256_format_chk
  CHECK (sha256_hash IS NULL OR sha256_hash ~ '^[0-9a-fA-F]{64}$');

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_document_hash_format_chk;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_document_hash_format_chk
  CHECK (document_hash IS NULL OR document_hash ~ '^[0-9a-fA-F]{64}$');

-- =========================================================================
-- 5. F-12: Missing Lookup Indexes, Line Uniqueness, PO Math, Payment Ref Idempotency
-- =========================================================================
CREATE INDEX IF NOT EXISTS idx_purchase_orders_company_vendor
  ON public.purchase_orders (company_id, vendor_id);

CREATE INDEX IF NOT EXISTS idx_po_line_items_company_po
  ON public.po_line_items (company_id, po_id);

CREATE INDEX IF NOT EXISTS idx_invoice_line_items_company_inv
  ON public.invoice_line_items (company_id, invoice_id);

CREATE INDEX IF NOT EXISTS idx_invoice_payments_company_inv
  ON public.invoice_payments (company_id, invoice_id);

CREATE INDEX IF NOT EXISTS idx_invoice_audit_events_company_inv
  ON public.invoice_audit_events (company_id, invoice_id);

CREATE INDEX IF NOT EXISTS idx_invoice_evidence_company_inv
  ON public.invoice_evidence (company_id, invoice_id);

CREATE INDEX IF NOT EXISTS idx_invoice_discrepancies_company_inv
  ON public.invoice_discrepancies (company_id, invoice_id);

ALTER TABLE public.po_line_items
  DROP CONSTRAINT IF EXISTS po_line_items_company_po_line_key;

ALTER TABLE public.po_line_items
  ADD CONSTRAINT po_line_items_company_po_line_key
  UNIQUE (company_id, po_id, line_number);

ALTER TABLE public.invoice_line_items
  DROP CONSTRAINT IF EXISTS invoice_line_items_company_inv_line_key;

ALTER TABLE public.invoice_line_items
  ADD CONSTRAINT invoice_line_items_company_inv_line_key
  UNIQUE (company_id, invoice_id, line_number);

ALTER TABLE public.purchase_orders
  DROP CONSTRAINT IF EXISTS purchase_orders_total_math_chk;

ALTER TABLE public.purchase_orders
  ADD CONSTRAINT purchase_orders_total_math_chk
  CHECK (abs((subtotal + tax_amount) - total_amount) <= 0.05);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_invoice_payments_confirmed_ref
  ON public.invoice_payments (company_id, invoice_id, lower(btrim(reference_number)))
  WHERE status = 'Confirmed'
    AND reference_number IS NOT NULL
    AND btrim(reference_number) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uniq_invoice_discrepancies_active_po
  ON public.invoice_discrepancies (
    company_id,
    invoice_id,
    category,
    title,
    COALESCE(expected_value, ''),
    COALESCE(actual_value, '')
  )
  WHERE category = 'po_mismatch'
    AND status IN ('open', 'acknowledged');

-- =========================================================================
-- 6. F-05: Atomic SECURITY INVOKER Multi-Table RPCs (RLS Enforced)
-- =========================================================================
CREATE OR REPLACE FUNCTION public.create_purchase_order_atomic(
  p_company_id uuid,
  p_vendor_id uuid,
  p_po_number text,
  p_po_date date,
  p_agreed_credit_days integer,
  p_has_written_agreement boolean,
  p_subtotal numeric,
  p_tax_amount numeric,
  p_total_amount numeric,
  p_notes text,
  p_line_items jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_po_id uuid;
  v_line jsonb;
  v_idx integer := 0;
BEGIN
  IF p_line_items IS NULL OR jsonb_typeof(p_line_items) <> 'array' OR jsonb_array_length(p_line_items) < 1 THEN
    RAISE EXCEPTION 'Purchase order must include at least one line item.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.purchase_orders (
    company_id, vendor_id, po_number, po_date, agreed_credit_days,
    has_written_agreement, subtotal, tax_amount, total_amount, status, notes
  )
  VALUES (
    p_company_id, p_vendor_id, btrim(p_po_number), p_po_date, p_agreed_credit_days,
    p_has_written_agreement, p_subtotal, p_tax_amount, p_total_amount, 'Open', NULLIF(btrim(COALESCE(p_notes, '')), '')
  )
  RETURNING id INTO v_po_id;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_line_items)
  LOOP
    v_idx := v_idx + 1;
    INSERT INTO public.po_line_items (
      company_id, po_id, line_number, description, sku, quantity, unit, unit_price, tax_rate, line_total
    )
    VALUES (
      p_company_id,
      v_po_id,
      COALESCE((v_line->>'line_number')::integer, v_idx),
      btrim(v_line->>'description'),
      NULLIF(btrim(COALESCE(v_line->>'sku', '')), ''),
      (v_line->>'quantity')::numeric,
      COALESCE(NULLIF(btrim(COALESCE(v_line->>'unit', '')), ''), 'NOS'),
      (v_line->>'unit_price')::numeric,
      COALESCE((v_line->>'tax_rate')::numeric, 0),
      (v_line->>'line_total')::numeric
    );
  END LOOP;

  RETURN v_po_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_invoice_bundle_atomic(
  p_company_id uuid,
  p_vendor_name text,
  p_udyam_number text,
  p_udyam_registration_date date,
  p_vendor_gstin text,
  p_enterprise_tier text,
  p_activity_type text,
  p_udyam_verified boolean,
  p_po_id uuid,
  p_po_number text,
  p_invoice_number text,
  p_amount numeric,
  p_subtotal numeric,
  p_tax_amount numeric,
  p_discount_amount numeric,
  p_currency text,
  p_delivery_date date,
  p_has_written_agreement boolean,
  p_agreed_credit_days integer,
  p_credit_term_basis text,
  p_document_hash text,
  p_duplicate_status text,
  p_duplicate_of_invoice_id uuid,
  p_po_match_status text,
  p_defect_objection jsonb DEFAULT NULL,
  p_line_items jsonb DEFAULT NULL,
  p_evidence jsonb DEFAULT NULL,
  p_discrepancies jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_vendor_id uuid;
  v_vendor_reused boolean := false;
  v_invoice_id uuid;
  v_norm_udyam text := NULLIF(upper(btrim(COALESCE(p_udyam_number, ''))), '');
  v_item jsonb;
  v_idx integer := 0;
BEGIN
  -- Lock company row to ensure authorized write scope and serialize vendor dedupe cleanly
  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace not accessible.' USING ERRCODE = '42501';
  END IF;

  SELECT v.id
  INTO v_vendor_id
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    )
  ORDER BY v.created_at, v.id
  LIMIT 1;

  IF v_vendor_id IS NOT NULL THEN
    v_vendor_reused := true;
  ELSE
    INSERT INTO public.vendors (
      company_id, name, udyam_number, udyam_registration_date, gstin,
      enterprise_tier, activity_type, eligibility_verified_at, eligibility_source
    )
    VALUES (
      p_company_id,
      btrim(p_vendor_name),
      v_norm_udyam,
      p_udyam_registration_date,
      NULLIF(upper(btrim(COALESCE(p_vendor_gstin, ''))), ''),
      p_enterprise_tier,
      p_activity_type,
      CASE WHEN p_udyam_verified THEN now() ELSE NULL END,
      CASE WHEN p_udyam_verified THEN 'User Confirmed Udyam Portal Check' ELSE NULL END
    )
    RETURNING id INTO v_vendor_id;
  END IF;

  INSERT INTO public.invoices (
    company_id, vendor_id, po_id, po_number, invoice_number, amount,
    subtotal, tax_amount, discount_amount, currency, delivery_date,
    has_written_agreement, agreed_credit_days, credit_term_basis,
    document_hash, duplicate_status, duplicate_of_invoice_id, po_match_status, status
  )
  VALUES (
    p_company_id, v_vendor_id, p_po_id, NULLIF(btrim(COALESCE(p_po_number, '')), ''),
    btrim(p_invoice_number), p_amount, p_subtotal, p_tax_amount, p_discount_amount,
    COALESCE(NULLIF(btrim(COALESCE(p_currency, '')), ''), 'INR'),
    p_delivery_date, p_has_written_agreement, p_agreed_credit_days,
    COALESCE(NULLIF(btrim(COALESCE(p_credit_term_basis, '')), ''), 'unknown'),
    NULLIF(lower(btrim(COALESCE(p_document_hash, ''))), ''),
    COALESCE(p_duplicate_status, 'none'),
    p_duplicate_of_invoice_id,
    COALESCE(p_po_match_status, 'unmatched'),
    'Pending'
  )
  RETURNING id INTO v_invoice_id;

  IF p_defect_objection IS NOT NULL AND jsonb_typeof(p_defect_objection) = 'object' THEN
    INSERT INTO public.defect_objections (
      company_id, invoice_id, objection_date, reason
    )
    VALUES (
      p_company_id,
      v_invoice_id,
      (p_defect_objection->>'objection_date')::date,
      btrim(p_defect_objection->>'reason')
    );
  END IF;

  IF p_line_items IS NOT NULL AND jsonb_typeof(p_line_items) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_line_items)
    LOOP
      v_idx := v_idx + 1;
      INSERT INTO public.invoice_line_items (
        company_id, invoice_id, line_number, description, sku, quantity,
        unit, unit_price, discount_amount, tax_rate, line_total
      )
      VALUES (
        p_company_id,
        v_invoice_id,
        COALESCE((v_item->>'line_number')::integer, v_idx),
        btrim(v_item->>'description'),
        NULLIF(btrim(COALESCE(v_item->>'sku', '')), ''),
        (v_item->>'quantity')::numeric,
        COALESCE(NULLIF(btrim(COALESCE(v_item->>'unit', '')), ''), 'NOS'),
        (v_item->>'unit_price')::numeric,
        COALESCE((v_item->>'discount_amount')::numeric, 0),
        COALESCE((v_item->>'tax_rate')::numeric, 0),
        (v_item->>'line_total')::numeric
      );
    END LOOP;
  END IF;

  IF p_evidence IS NOT NULL AND jsonb_typeof(p_evidence) = 'object' THEN
    INSERT INTO public.invoice_evidence (
      company_id, invoice_id, evidence_type, file_name, mime_type,
      file_size_bytes, sha256_hash, notes
    )
    VALUES (
      p_company_id,
      v_invoice_id,
      COALESCE(NULLIF(p_evidence->>'evidence_type', ''), 'invoice_document'),
      NULLIF(p_evidence->>'file_name', ''),
      NULLIF(p_evidence->>'mime_type', ''),
      (p_evidence->>'file_size_bytes')::integer,
      NULLIF(lower(btrim(COALESCE(p_evidence->>'sha256_hash', ''))), ''),
      NULLIF(p_evidence->>'notes', '')
    );
  END IF;

  IF p_discrepancies IS NOT NULL AND jsonb_typeof(p_discrepancies) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_discrepancies)
    LOOP
      INSERT INTO public.invoice_discrepancies (
        company_id, invoice_id, category, severity, title,
        explanation, expected_value, actual_value, status
      )
      VALUES (
        p_company_id,
        v_invoice_id,
        v_item->>'category',
        v_item->>'severity',
        v_item->>'title',
        v_item->>'explanation',
        NULLIF(v_item->>'expected_value', ''),
        NULLIF(v_item->>'actual_value', ''),
        'open'
      );
    END LOOP;
  END IF;

  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    v_invoice_id,
    'invoice_created',
    'user',
    'Saved invoice ' || btrim(p_invoice_number) || ' (INR ' || p_amount::text || ')',
    jsonb_build_object(
      'duplicateStatus', COALESCE(p_duplicate_status, 'none'),
      'poMatchStatus', COALESCE(p_po_match_status, 'unmatched'),
      'vendorReused', v_vendor_reused
    )
  );

  RETURN jsonb_build_object(
    'vendor_id', v_vendor_id,
    'vendor_reused', v_vendor_reused,
    'invoice_id', v_invoice_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.link_invoice_to_po_atomic(
  p_company_id uuid,
  p_invoice_id uuid,
  p_po_id uuid,
  p_po_number text,
  p_po_match_status text,
  p_discrepancies jsonb DEFAULT '[]'::jsonb,
  p_score numeric DEFAULT 0
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_updated_id uuid;
  v_prev_po_id uuid;
  v_item jsonb;
  v_title text;
  v_expected text;
  v_actual text;
  v_same_po_rel boolean;
BEGIN
  -- Lock target invoice row to serialize concurrent PO link / re-link calls
  SELECT po_id
  INTO v_prev_po_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target invoice not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF p_po_id IS NOT NULL THEN
    PERFORM 1
    FROM public.purchase_orders
    WHERE id = p_po_id
      AND company_id = p_company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_same_po_rel := (v_prev_po_id IS NOT NULL AND v_prev_po_id = p_po_id);

  UPDATE public.invoices
  SET
    po_id = p_po_id,
    po_number = p_po_number,
    po_match_status = p_po_match_status
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  RETURNING id INTO v_updated_id;

  -- Resolve obsolete active po_mismatch discrepancies (preserving historical records)
  UPDATE public.invoice_discrepancies d
  SET
    status = 'resolved',
    resolved_at = now()
  WHERE d.company_id = p_company_id
    AND d.invoice_id = v_updated_id
    AND d.category = 'po_mismatch'
    AND d.status IN ('open', 'acknowledged')
    AND (
      NOT v_same_po_rel
      OR NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(p_discrepancies, '[]'::jsonb)) AS elem
        WHERE elem->>'title' = d.title
          AND COALESCE(NULLIF(elem->>'expected_value', ''), '') = COALESCE(d.expected_value, '')
          AND COALESCE(NULLIF(elem->>'actual_value', ''), '') = COALESCE(d.actual_value, '')
      )
    );

  IF p_discrepancies IS NOT NULL AND jsonb_typeof(p_discrepancies) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_discrepancies)
    LOOP
      v_title := v_item->>'title';
      v_expected := NULLIF(v_item->>'expected_value', '');
      v_actual := NULLIF(v_item->>'actual_value', '');

      -- Skip if active mismatch already exists, OR if this exact mismatch was already
      -- resolved/dismissed on the SAME (invoice, PO) relationship.
      IF EXISTS (
        SELECT 1
        FROM public.invoice_discrepancies d
        WHERE d.company_id = p_company_id
          AND d.invoice_id = v_updated_id
          AND d.category = COALESCE(v_item->>'category', 'po_mismatch')
          AND d.title = v_title
          AND COALESCE(d.expected_value, '') = COALESCE(v_expected, '')
          AND COALESCE(d.actual_value, '') = COALESCE(v_actual, '')
          AND (
            d.status IN ('open', 'acknowledged')
            OR (v_same_po_rel AND d.status IN ('resolved', 'dismissed'))
          )
      ) THEN
        CONTINUE;
      END IF;

      INSERT INTO public.invoice_discrepancies (
        company_id, invoice_id, category, severity, title,
        explanation, expected_value, actual_value, status
      )
      VALUES (
        p_company_id,
        v_updated_id,
        v_item->>'category',
        v_item->>'severity',
        v_title,
        v_item->>'explanation',
        v_expected,
        v_actual,
        'open'
      );
    END LOOP;
  END IF;

  INSERT INTO public.invoice_audit_events (
    company_id, invoice_id, event_type, actor_type, summary, details
  )
  VALUES (
    p_company_id,
    v_updated_id,
    'po_linked',
    'user',
    'Linked to ' || p_po_number || ' (' || p_po_match_status || ')',
    jsonb_build_object('poNumber', p_po_number, 'score', p_score)
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_purchase_order_atomic(uuid, uuid, text, date, integer, boolean, numeric, numeric, numeric, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase_order_atomic(uuid, uuid, text, date, integer, boolean, numeric, numeric, numeric, text, jsonb) TO authenticated;

REVOKE ALL ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) TO authenticated;

REVOKE ALL ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) TO authenticated;

COMMIT;
