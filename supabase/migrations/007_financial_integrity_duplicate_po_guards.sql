-- ArthNex Phase 1 Financial Integrity & Duplicate / Cross-Vendor PO Guards
-- Forward-only, transactional, idempotent migration.
-- Does NOT modify migrations 001-006.
-- Does NOT alter, reverse, unlink, or delete existing historical records.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.

BEGIN;

-- =========================================================================
-- 1. Non-Destructive Preflight Diagnostic Notices
--    Reports pre-existing integrity anomalies WITHOUT modifying any row.
-- =========================================================================
DO $$
DECLARE
  v_cross_vendor_count integer;
  v_dup_confirmed_pay_count integer;
BEGIN
  SELECT count(*)
  INTO v_cross_vendor_count
  FROM public.invoices i
  JOIN public.purchase_orders po ON po.id = i.po_id
  WHERE i.company_id <> po.company_id OR i.vendor_id <> po.vendor_id;

  IF v_cross_vendor_count > 0 THEN
    RAISE NOTICE
      'Preflight (007): Found % pre-existing invoice(s) linked to a PO with mismatched company_id or vendor_id. Preserved untouched; new/modified cross-vendor links will be blocked.',
      v_cross_vendor_count;
  END IF;

  SELECT count(*)
  INTO v_dup_confirmed_pay_count
  FROM public.invoice_payments p
  JOIN public.invoices i ON i.id = p.invoice_id
  WHERE i.duplicate_status = 'confirmed_duplicate'
    AND p.status = 'Confirmed';

  IF v_dup_confirmed_pay_count > 0 THEN
    RAISE NOTICE
      'Preflight (007): Found % pre-existing Confirmed payment(s) on confirmed_duplicate invoice(s). Preserved untouched; reversals remain allowed while all new payment inserts, deletions, and core field tampering are blocked.',
      v_dup_confirmed_pay_count;
  END IF;
END
$$;

-- =========================================================================
-- 2. Invoice Integrity Trigger (M-03 FOR SHARE locking + Duplicate Guards)
-- =========================================================================
CREATE OR REPLACE FUNCTION public.guard_invoice_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_po_company_id uuid;
  v_po_vendor_id uuid;
BEGIN
  -- Block settling, entering Disputed status, logging a new statutory objection,
  -- or clearing objection resolution on a confirmed duplicate invoice.
  -- Historical status='Paid' or 'Disputed' recorded prior to duplicate confirmation
  -- is not rewritten.
  IF NEW.duplicate_status = 'confirmed_duplicate' THEN
    IF NEW.status = 'Paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Paid') THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot be marked Paid.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.status = 'Disputed' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'Disputed') THEN
      IF TG_OP = 'UPDATE'
         AND current_setting('arthnex.in_dup_payment_recalc', true) = 'true'
         AND OLD.written_objection_date IS NOT NULL
         AND NEW.written_objection_date IS NOT DISTINCT FROM OLD.written_objection_date
         AND OLD.objection_resolution_date IS NULL
         AND NEW.objection_resolution_date IS NULL THEN
        -- trg_calculate_msme_statutory_deadline (001) coerces non-Paid rows with a
        -- pre-existing open objection to Disputed; override deterministically back to
        -- Pending for confirmed_duplicate during historical payment reversal (M-02).
        NEW.status := 'Pending';
      ELSE
        RAISE EXCEPTION
          'Confirmed duplicate invoice cannot be transitioned to Disputed status.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    IF (TG_OP = 'INSERT' AND NEW.written_objection_date IS NOT NULL)
       OR (
         TG_OP = 'UPDATE'
         AND NEW.written_objection_date IS DISTINCT FROM OLD.written_objection_date
         AND NEW.written_objection_date IS NOT NULL
       ) THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot receive new statutory defect objections.'
        USING ERRCODE = 'P0001';
    END IF;

    IF TG_OP = 'UPDATE'
       AND OLD.objection_resolution_date IS NOT NULL
       AND NEW.objection_resolution_date IS NULL THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice defect objection resolution cannot be cleared.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Enforce invoices.(company_id, vendor_id) = purchase_orders.(company_id, vendor_id)
  -- on every INSERT and every UPDATE modifying po_id, company_id, or vendor_id.
  -- M-03: Acquire FOR SHARE on purchase_orders so a concurrent UPDATE to
  -- purchase_orders.(company_id, vendor_id) (FOR NO KEY UPDATE) cannot race.
  -- Lock order is always invoices -> purchase_orders (guard_po_ownership_change
  -- never locks invoices rows), avoiding lock-order deadlocks.
  -- Unrelated updates (e.g. reversing a historical payment on a pre-existing bad link)
  -- are NOT blocked so historical records are preserved without automatic alteration.
  IF NEW.po_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.po_id IS DISTINCT FROM OLD.po_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id
     ) THEN
    SELECT po.company_id, po.vendor_id
    INTO v_po_company_id, v_po_vendor_id
    FROM public.purchase_orders po
    WHERE po.id = NEW.po_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Referenced purchase order % not found or unauthorized.',
        NEW.po_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_po_company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION
        'Cross-company PO link rejected: invoice company does not match purchase order company.'
        USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM NEW.vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_invoice_integrity ON public.invoices;

CREATE TRIGGER trg_guard_invoice_integrity
BEFORE INSERT OR UPDATE ON public.invoices
FOR EACH ROW
EXECUTE FUNCTION public.guard_invoice_integrity();

REVOKE ALL ON FUNCTION public.guard_invoice_integrity() FROM PUBLIC, anon, authenticated;

-- Prevent mutating purchase_orders.(company_id, vendor_id) while linked invoices reference it.
CREATE OR REPLACE FUNCTION public.guard_po_ownership_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id)
     AND EXISTS (
       SELECT 1
       FROM public.invoices i
       WHERE i.po_id = OLD.id
         AND (i.company_id IS DISTINCT FROM NEW.company_id OR i.vendor_id IS DISTINCT FROM NEW.vendor_id)
     ) THEN
    RAISE EXCEPTION
      'Cannot change purchase order company_id or vendor_id while linked invoices reference it.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_po_ownership_change ON public.purchase_orders;

CREATE TRIGGER trg_guard_po_ownership_change
BEFORE UPDATE OF company_id, vendor_id ON public.purchase_orders
FOR EACH ROW
EXECUTE FUNCTION public.guard_po_ownership_change();

REVOKE ALL ON FUNCTION public.guard_po_ownership_change() FROM PUBLIC, anon, authenticated;

-- =========================================================================
-- 3. Payment Ledger Recalculation Replacement (M-02)
--    Preserves exact 006 behavior for non-duplicate invoices.
--    For confirmed_duplicate invoices, never transitions status to Disputed
--    or newly to Paid when recalculating after a historical payment reversal;
--    instead sets status = 'Pending' and paid_date = NULL when underpaid,
--    while keeping duplicate_status = 'confirmed_duplicate' and all history.
--    Restored to exact 006 definition by 007 rollback script.
-- =========================================================================
CREATE OR REPLACE FUNCTION public.recalculate_invoice_payment_ledger(p_invoice_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_invoice_amount numeric(14,2);
  v_duplicate_status text;
  v_current_status text;
  v_total_paid numeric(14,2);
  v_latest_paid_date date;
  v_has_open_objection boolean;
BEGIN
  IF p_invoice_id IS NULL THEN
    RETURN;
  END IF;

  SELECT amount, duplicate_status, status
  INTO v_invoice_amount, v_duplicate_status, v_current_status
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

  IF v_duplicate_status = 'confirmed_duplicate' THEN
    PERFORM set_config('arthnex.in_dup_payment_recalc', 'true', true);
    UPDATE public.invoices
    SET
      paid_amount = v_total_paid,
      status = CASE
        WHEN v_total_paid >= v_invoice_amount AND v_current_status = 'Paid' THEN 'Paid'
        ELSE 'Pending'
      END,
      paid_date = CASE
        WHEN v_total_paid >= v_invoice_amount AND v_current_status = 'Paid'
          THEN COALESCE(v_latest_paid_date, paid_date)
        ELSE NULL
      END
    WHERE id = p_invoice_id;
    PERFORM set_config('arthnex.in_dup_payment_recalc', 'false', true);
    RETURN;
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

REVOKE ALL ON FUNCTION public.recalculate_invoice_payment_ledger(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recalculate_invoice_payment_ledger(uuid) TO authenticated;

-- =========================================================================
-- 4. Payment Ledger Guard (M-01 DELETE + F-03 FOR UPDATE + F-04 + F-11)
--    - Uses FOR UPDATE (matching recalculate_invoice_payment_ledger) in
--      deterministic invoice_id::text order.
--    - Blocks ALL new payment inserts (Pending, Confirmed, Reversed) on a
--      confirmed_duplicate invoice.
--    - Blocks ALL direct DELETEs of payment rows on a confirmed_duplicate
--      invoice (M-01). Cascade deletes from parent invoice removal still
--      proceed because the parent row no longer exists during AFTER DELETE.
--    - Preserves historical payments; allows ONLY Confirmed -> Reversed
--      status transitions on confirmed_duplicate without altering company_id,
--      invoice_id, amount, or payment_date.
--      (L-02: notes/payment_mode/reference_number remain editable so reversal
--      annotations can be attached without modifying core financial fields.)
-- =========================================================================
CREATE OR REPLACE FUNCTION public.guard_duplicate_invoice_payments()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_first_id uuid;
  v_second_id uuid;
  v_old_duplicate_status text;
  v_new_duplicate_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT i.duplicate_status
    INTO v_old_duplicate_status
    FROM public.invoices i
    WHERE i.id = OLD.invoice_id
      AND i.company_id = OLD.company_id
    FOR UPDATE;

    IF v_old_duplicate_status = 'confirmed_duplicate' THEN
      RAISE EXCEPTION
        'Historical payment records cannot be deleted from a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION
      'Payment company_id is immutable and cannot be transferred across tenants.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT i.duplicate_status
    INTO v_new_duplicate_status
    FROM public.invoices i
    WHERE i.id = NEW.invoice_id
      AND i.company_id = NEW.company_id
    FOR UPDATE;

    IF v_new_duplicate_status = 'confirmed_duplicate' THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot accept new payment records of any status.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE': lock involved invoice rows in deterministic order (matches 006)
  IF OLD.invoice_id IS DISTINCT FROM NEW.invoice_id THEN
    IF OLD.invoice_id::text < NEW.invoice_id::text THEN
      v_first_id := OLD.invoice_id;
      v_second_id := NEW.invoice_id;
    ELSE
      v_first_id := NEW.invoice_id;
      v_second_id := OLD.invoice_id;
    END IF;

    PERFORM 1 FROM public.invoices WHERE id = v_first_id FOR UPDATE;
    PERFORM 1 FROM public.invoices WHERE id = v_second_id FOR UPDATE;

    SELECT i.duplicate_status
    INTO v_old_duplicate_status
    FROM public.invoices i
    WHERE i.id = OLD.invoice_id;

    SELECT i.duplicate_status
    INTO v_new_duplicate_status
    FROM public.invoices i
    WHERE i.id = NEW.invoice_id
      AND i.company_id = NEW.company_id;
  ELSE
    SELECT i.duplicate_status
    INTO v_new_duplicate_status
    FROM public.invoices i
    WHERE i.id = NEW.invoice_id
      AND i.company_id = NEW.company_id
    FOR UPDATE;
    v_old_duplicate_status := v_new_duplicate_status;
  END IF;

  IF v_old_duplicate_status = 'confirmed_duplicate'
     OR v_new_duplicate_status = 'confirmed_duplicate' THEN
    IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
      RAISE EXCEPTION
        'Historical payment ownership cannot be changed on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION
        'Historical payment amount cannot be modified on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.payment_date IS DISTINCT FROM OLD.payment_date THEN
      RAISE EXCEPTION
        'Historical payment date cannot be modified on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (OLD.status = 'Confirmed' AND NEW.status = 'Reversed') THEN
      RAISE EXCEPTION
        'Only a Confirmed to Reversed transition is permitted for historical payments on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_duplicate_invoice_payments ON public.invoice_payments;

CREATE TRIGGER trg_guard_duplicate_invoice_payments
BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_payments
FOR EACH ROW
EXECUTE FUNCTION public.guard_duplicate_invoice_payments();

REVOKE ALL ON FUNCTION public.guard_duplicate_invoice_payments() FROM PUBLIC, anon, authenticated;

-- =========================================================================
-- 5. Defect Objection Guard (M-01 DELETE + F-02 INSERT/UPDATE + FOR UPDATE)
--    - Blocks INSERT and direct DELETE on confirmed_duplicate invoices.
--    - Cascade deletes from parent invoice removal still proceed because the
--      parent row no longer exists during AFTER DELETE.
--    - Blocks UPDATE reassigning company_id or moving an objection to/from a
--      confirmed_duplicate invoice.
--    - Blocks UPDATE changing objection_date, clearing resolved_date (reopening),
--      altering an already-set resolved_date, or updating an open objection
--      without resolving it.
--      (L-02: one-time resolution setting resolved_date from NULL -> date
--      remains intentionally allowed so historical disputes can be closed.)
-- =========================================================================
CREATE OR REPLACE FUNCTION public.guard_duplicate_defect_objection()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_first_id uuid;
  v_second_id uuid;
  v_old_duplicate_status text;
  v_new_duplicate_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT i.duplicate_status
    INTO v_old_duplicate_status
    FROM public.invoices i
    WHERE i.id = OLD.invoice_id
      AND i.company_id = OLD.company_id
    FOR UPDATE;

    IF v_old_duplicate_status = 'confirmed_duplicate' THEN
      RAISE EXCEPTION
        'Historical defect objection records cannot be deleted from a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT i.duplicate_status
    INTO v_new_duplicate_status
    FROM public.invoices i
    WHERE i.id = NEW.invoice_id
      AND i.company_id = NEW.company_id
    FOR UPDATE;

    IF v_new_duplicate_status = 'confirmed_duplicate' THEN
      RAISE EXCEPTION
        'Confirmed duplicate invoice cannot receive new statutory defect objections.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION
      'Defect objection company_id is immutable and cannot be transferred across tenants.'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.invoice_id IS DISTINCT FROM NEW.invoice_id THEN
    IF OLD.invoice_id::text < NEW.invoice_id::text THEN
      v_first_id := OLD.invoice_id;
      v_second_id := NEW.invoice_id;
    ELSE
      v_first_id := NEW.invoice_id;
      v_second_id := OLD.invoice_id;
    END IF;

    PERFORM 1 FROM public.invoices WHERE id = v_first_id FOR UPDATE;
    PERFORM 1 FROM public.invoices WHERE id = v_second_id FOR UPDATE;

    SELECT i.duplicate_status
    INTO v_old_duplicate_status
    FROM public.invoices i
    WHERE i.id = OLD.invoice_id;

    SELECT i.duplicate_status
    INTO v_new_duplicate_status
    FROM public.invoices i
    WHERE i.id = NEW.invoice_id
      AND i.company_id = NEW.company_id;

    IF v_old_duplicate_status = 'confirmed_duplicate'
       OR v_new_duplicate_status = 'confirmed_duplicate' THEN
      RAISE EXCEPTION
        'Defect objection cannot be reassigned to or from a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
  END IF;

  SELECT i.duplicate_status
  INTO v_new_duplicate_status
  FROM public.invoices i
  WHERE i.id = NEW.invoice_id
    AND i.company_id = NEW.company_id
  FOR UPDATE;

  IF v_new_duplicate_status = 'confirmed_duplicate' THEN
    IF NEW.objection_date IS DISTINCT FROM OLD.objection_date THEN
      RAISE EXCEPTION
        'Defect objection date cannot be modified on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    IF OLD.resolved_date IS NOT NULL AND NEW.resolved_date IS NULL THEN
      RAISE EXCEPTION
        'Resolved defect objection cannot be reopened on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    IF OLD.resolved_date IS NOT NULL AND NEW.resolved_date IS DISTINCT FROM OLD.resolved_date THEN
      RAISE EXCEPTION
        'Historical defect objection resolution date cannot be modified on a confirmed duplicate invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    -- Prevent updating an unresolved objection without resolving it, because
    -- AFTER UPDATE handle_defect_objection() would transition invoice status to Disputed.
    IF NEW.resolved_date IS NULL THEN
      RAISE EXCEPTION
        'Cannot update an unresolved defect objection on a confirmed duplicate invoice without closing it.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_duplicate_defect_objection ON public.defect_objections;

CREATE TRIGGER trg_guard_duplicate_defect_objection
BEFORE INSERT OR UPDATE OR DELETE ON public.defect_objections
FOR EACH ROW
EXECUTE FUNCTION public.guard_duplicate_defect_objection();

REVOKE ALL ON FUNCTION public.guard_duplicate_defect_objection() FROM PUBLIC, anon, authenticated;

-- =========================================================================
-- 6. Hardened Atomic RPCs (SECURITY INVOKER, search_path = '')
--    - M-03: explicit FOR SHARE lock on purchase_orders row before ownership validation.
--    - L-01: accurate comment on companies FOR SHARE check (does not serialize vendor inserts).
--    - F-05: deterministic vendor match ordering; refuses auto-linking PO
--      when vendor match is ambiguous (> 1 matching vendor row).
--    - L-06: distinct audit event types for po_linked, po_unlinked, and
--      po_reference_unmatched (p_po_id NULL with populated p_po_number).
-- =========================================================================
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
  v_vendor_match_count integer := 0;
  v_vendor_reused boolean := false;
  v_invoice_id uuid;
  v_po_vendor_id uuid;
  v_norm_udyam text := NULLIF(upper(btrim(COALESCE(p_udyam_number, ''))), '');
  v_item jsonb;
  v_idx integer := 0;
BEGIN
  IF COALESCE(p_duplicate_status, 'none') = 'confirmed_duplicate'
     AND p_defect_objection IS NOT NULL
     AND jsonb_typeof(p_defect_objection) = 'object' THEN
    RAISE EXCEPTION
      'Confirmed duplicate invoice cannot receive new statutory defect objections.'
      USING ERRCODE = 'P0001';
  END IF;

  -- L-01: Verify authorized company workspace exists and prevent concurrent deletion.
  -- Note: FOR SHARE allows concurrent readers and does NOT serialize concurrent vendor inserts.
  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace not accessible.' USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::integer
  INTO v_vendor_match_count
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    );

  IF v_vendor_match_count > 1 AND p_po_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Ambiguous vendor identity: refusing automatic Purchase Order link.'
      USING ERRCODE = '23514';
  END IF;

  -- Deterministic ordering identical to client resolveCompanyVendorDeterministic()
  SELECT v.id
  INTO v_vendor_id
  FROM public.vendors v
  WHERE v.company_id = p_company_id
    AND (
      (v_norm_udyam IS NOT NULL AND upper(btrim(v.udyam_number)) = v_norm_udyam)
      OR lower(btrim(v.name)) = lower(btrim(p_vendor_name))
    )
  ORDER BY v.created_at ASC, v.id ASC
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

  IF p_po_id IS NOT NULL THEN
    -- M-03: Lock PO row FOR SHARE before verifying vendor/company ownership
    SELECT po.vendor_id
    INTO v_po_vendor_id
    FROM public.purchase_orders po
    WHERE po.id = p_po_id
      AND po.company_id = p_company_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM v_vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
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
  v_inv_vendor_id uuid;
  v_po_vendor_id uuid;
  v_item jsonb;
  v_title text;
  v_expected text;
  v_actual text;
  v_same_po_rel boolean;
  v_clean_po_number text;
  v_event_type text;
  v_event_summary text;
BEGIN
  -- Lock target invoice row first (consistent lock order: invoices -> purchase_orders)
  SELECT po_id, vendor_id
  INTO v_prev_po_id, v_inv_vendor_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target invoice not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF p_po_id IS NOT NULL THEN
    -- M-03: Lock PO row FOR SHARE before validating vendor/company ownership
    SELECT vendor_id
    INTO v_po_vendor_id
    FROM public.purchase_orders
    WHERE id = p_po_id
      AND company_id = p_company_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Target purchase order not found or unauthorized.' USING ERRCODE = '42501';
    END IF;

    IF v_po_vendor_id IS DISTINCT FROM v_inv_vendor_id THEN
      RAISE EXCEPTION
        'Cross-vendor PO link rejected: invoice vendor does not match purchase order vendor.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_same_po_rel := (v_prev_po_id IS NOT NULL AND v_prev_po_id = p_po_id);
  v_clean_po_number := NULLIF(btrim(COALESCE(p_po_number, '')), '');

  -- L-06: Explicit event semantics for link, unlink, and unmatched reference
  IF p_po_id IS NOT NULL THEN
    v_event_type := 'po_linked';
    v_event_summary :=
      'Linked to '
      || COALESCE(v_clean_po_number, p_po_id::text)
      || ' ('
      || COALESCE(NULLIF(btrim(COALESCE(p_po_match_status, '')), ''), 'unmatched')
      || ')';
  ELSIF v_clean_po_number IS NULL THEN
    v_event_type := 'po_unlinked';
    v_event_summary := 'Unlinked from purchase order';
  ELSE
    v_event_type := 'po_reference_unmatched';
    v_event_summary :=
      'PO reference '
      || v_clean_po_number
      || ' unmatched ('
      || COALESCE(NULLIF(btrim(COALESCE(p_po_match_status, '')), ''), 'unmatched')
      || ')';
  END IF;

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
    v_event_type,
    'user',
    v_event_summary,
    jsonb_build_object('poId', p_po_id, 'poNumber', p_po_number, 'score', p_score)
  );

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_bundle_atomic(uuid, text, text, date, text, text, text, boolean, uuid, text, text, numeric, numeric, numeric, numeric, text, date, boolean, integer, text, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb) TO authenticated;

REVOKE ALL ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_invoice_to_po_atomic(uuid, uuid, uuid, text, text, jsonb, numeric) TO authenticated;

COMMIT;
