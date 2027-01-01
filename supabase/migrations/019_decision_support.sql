BEGIN;

-- Restrictive policies supplement the original ownership policies. Consult the
-- verified Auth row and require a matching boolean claim in the current JWT.
CREATE OR REPLACE FUNCTION public.workspace_permitted(p_company uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_raw_claims text;
  v_claim_val jsonb;
BEGIN
  IF p_company IS NULL OR p_company = '00000000-0000-0000-0000-000000000001'::uuid THEN
    RETURN false;
  END IF;

  v_raw_claims := nullif(current_setting('request.jwt.claims', true), '');
  IF v_raw_claims IS NULL THEN
    RETURN false;
  END IF;

  BEGIN
    v_claim_val := v_raw_claims::jsonb -> 'is_anonymous';
  EXCEPTION WHEN others THEN
    RETURN false;
  END;

  IF v_claim_val IS NULL OR jsonb_typeof(v_claim_val) <> 'boolean' THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.companies c
    JOIN auth.users u ON u.id = c.owner_id
    WHERE c.id = p_company
      AND u.id = auth.uid()
      AND v_claim_val = to_jsonb(u.is_anonymous)
      AND (
        (u.is_anonymous IS TRUE AND c.is_sandbox IS TRUE)
        OR (u.is_anonymous IS FALSE AND u.email_confirmed_at IS NOT NULL)
      )
  );
END;
$$;
REVOKE ALL ON FUNCTION public.workspace_permitted(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.workspace_permitted(uuid) TO authenticated;

CREATE TABLE public.workspace_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  action text NOT NULL,
  actor_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id text NOT NULL,
  version text NOT NULL DEFAULT 'decision-v1',
  changes jsonb NOT NULL
);
CREATE INDEX workspace_audit_timeline
  ON public.workspace_audit (company_id, recorded_at DESC, id DESC);
ALTER TABLE public.workspace_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workspace_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.workspace_audit TO authenticated;
CREATE POLICY read_events ON public.workspace_audit
  FOR SELECT TO authenticated
  USING (public.workspace_permitted(company_id));

ALTER TABLE public.invoice_payments ADD COLUMN reversed_on date;
CREATE OR REPLACE FUNCTION public.stamp_reversal() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'Reversed' AND OLD.status <> 'Reversed' THEN
    NEW.reversed_on = (statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date;
  ELSE
    NEW.reversed_on = OLD.reversed_on;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER stamp_reversal
  BEFORE UPDATE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.stamp_reversal();

CREATE TABLE public.cash_inputs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('opening', 'receipt')),
  effective_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  collected numeric(14,2) NOT NULL DEFAULT 0 CHECK (collected >= 0 AND collected <= amount),
  source text NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 200),
  CHECK (kind = 'receipt' OR collected = 0)
);
CREATE UNIQUE INDEX cash_opening_per_day
  ON public.cash_inputs (company_id, effective_date)
  WHERE kind = 'opening';
CREATE UNIQUE INDEX po_line_workspace_key
  ON public.po_line_items (company_id, po_id, id);

CREATE TABLE public.goods_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  po_id uuid NOT NULL,
  line_id uuid NOT NULL,
  grn_number text NOT NULL CHECK (length(trim(grn_number)) BETWEEN 1 AND 100),
  received_on date NOT NULL,
  received numeric(14,4) NOT NULL CHECK (received > 0),
  accepted numeric(14,4) NOT NULL CHECK (accepted >= 0),
  rejected numeric(14,4) NOT NULL CHECK (rejected >= 0),
  CHECK (accepted + rejected <= received),
  UNIQUE (company_id, grn_number, line_id),
  FOREIGN KEY (company_id, po_id, line_id)
    REFERENCES public.po_line_items (company_id, po_id, id) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION public.guard_receipt_quantity() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ordered numeric;
  previous numeric;
BEGIN
  SELECT l.quantity INTO STRICT ordered
  FROM public.po_line_items l
  JOIN public.purchase_orders p
    ON p.id = l.po_id AND p.company_id = l.company_id
  WHERE l.id = NEW.line_id
    AND l.company_id = NEW.company_id
    AND l.po_id = NEW.po_id
    AND p.status <> 'Cancelled'
  FOR UPDATE OF l, p;

  SELECT coalesce(sum(accepted), 0) INTO previous
  FROM public.goods_receipts
  WHERE line_id = NEW.line_id
    AND company_id = NEW.company_id
    AND id IS DISTINCT FROM NEW.id;

  IF previous + NEW.accepted > ordered THEN
    RAISE EXCEPTION 'Accepted quantity exceeds order';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_receipt
  BEFORE INSERT OR UPDATE ON public.goods_receipts
  FOR EACH ROW EXECUTE FUNCTION public.guard_receipt_quantity();

CREATE OR REPLACE FUNCTION public.capture_business_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  old_row jsonb = to_jsonb(OLD);
  new_row jsonb = to_jsonb(NEW);
  row_data jsonb = coalesce(new_row, old_row);
  diff jsonb;
  workspace uuid;
BEGIN
  workspace = CASE
    WHEN TG_TABLE_NAME = 'companies' THEN (row_data ->> 'id')::uuid
    ELSE (row_data ->> 'company_id')::uuid
  END;

  SELECT coalesce(jsonb_object_agg(k, jsonb_build_array(old_row -> k, new_row -> k)), '{}'::jsonb)
  INTO diff
  FROM unnest(ARRAY[
    'amount', 'status', 'payment_date', 'reversed_on',
    'accepted', 'received', 'rejected',
    'kind', 'effective_date', 'collected',
    'po_id', 'duplicate_status', 'resolved_at', 'paid_amount',
    'tax_regime', 'tax_slab_rate', 'rbi_bank_rate_override', 'po_match_status'
  ]) k
  WHERE old_row -> k IS DISTINCT FROM new_row -> k;

  INSERT INTO public.workspace_audit (
    company_id, entity, entity_id, action, actor_id, changes, request_id
  )
  VALUES (
    workspace,
    TG_TABLE_NAME,
    (row_data ->> 'id')::uuid,
    TG_OP,
    auth.uid(),
    diff,
    txid_current()::text
  );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_business_event() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_inputs', 'goods_receipts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO authenticated', t);
    EXECUTE format(
      'CREATE POLICY owner_access ON public.%I TO authenticated USING (public.workspace_permitted(company_id)) WITH CHECK (public.workspace_permitted(company_id))',
      t
    );
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'vendors', 'invoices', 'purchase_orders', 'po_line_items',
    'invoice_line_items', 'invoice_payments', 'defect_objections',
    'invoice_evidence', 'invoice_discrepancies', 'invoice_audit_events'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY verified_workspace ON public.%I AS RESTRICTIVE TO authenticated USING (public.workspace_permitted(company_id) OR company_id = %L::uuid) WITH CHECK (public.workspace_permitted(company_id))',
      t,
      '00000000-0000-0000-0000-000000000001'
    );
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'companies', 'vendors', 'invoices', 'purchase_orders', 'po_line_items',
    'invoice_line_items', 'invoice_payments', 'defect_objections',
    'invoice_evidence', 'invoice_discrepancies', 'cash_inputs', 'goods_receipts'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER capture_business_event AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.capture_business_event()',
      t
    );
  END LOOP;
END;
$$;

CREATE POLICY verified_company ON public.companies AS RESTRICTIVE FOR SELECT TO authenticated
  USING (public.workspace_permitted(id) OR id = '00000000-0000-0000-0000-000000000001'::uuid);

-- Existing invoker RPCs still append descriptive invoice notes. Only workspace_audit
-- is authoritative for actor and action.
CREATE OR REPLACE FUNCTION public.transition_exception(
  p_company_id uuid,
  p_invoice_id uuid,
  p_discrepancy_id uuid,
  p_status text,
  p_reason text,
  p_expected text,
  p_evidence_id uuid DEFAULT NULL
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  current_status text;
BEGIN
  IF NOT public.workspace_permitted(p_company_id) THEN
    RAISE EXCEPTION 'Record unavailable' USING ERRCODE = '42501';
  END IF;

  SELECT status INTO STRICT current_status
  FROM public.invoice_discrepancies
  WHERE company_id = p_company_id
    AND invoice_id = p_invoice_id
    AND id = p_discrepancy_id
  FOR UPDATE;

  IF current_status IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'Case changed. Reload before resolving.' USING ERRCODE = '40001';
  END IF;

  RETURN public.resolve_invoice_discrepancy_atomic(
    p_company_id,
    p_invoice_id,
    p_discrepancy_id,
    p_status,
    p_reason,
    p_evidence_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.transition_exception(uuid, uuid, uuid, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_exception(uuid, uuid, uuid, text, text, text, uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid) FROM authenticated;

CREATE OR REPLACE FUNCTION public.record_report_generation(
  p_company uuid,
  p_cutoff date,
  p_request uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.workspace_permitted(p_company) OR p_cutoff IS NULL OR p_request IS NULL THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.workspace_audit (
    id, company_id, entity, entity_id, action, actor_id, changes, request_id
  )
  VALUES (
    p_request, p_company, 'reports', p_request, 'generated', auth.uid(),
    jsonb_build_object('cutoff', p_cutoff), p_request::text
  )
  ON CONFLICT (id) DO NOTHING;

  IF NOT EXISTS (
    SELECT 1
    FROM public.workspace_audit
    WHERE id = p_request
      AND company_id = p_company
      AND actor_id = auth.uid()
      AND entity = 'reports'
      AND changes = jsonb_build_object('cutoff', p_cutoff)
  ) THEN
    RAISE EXCEPTION 'Request conflict' USING ERRCODE = '23505';
  END IF;

  RETURN p_request;
END;
$$;
REVOKE ALL ON FUNCTION public.record_report_generation(uuid, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_report_generation(uuid, date, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.authorized_alert_recipient(
  p_company uuid,
  p_email text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.companies c
    JOIN auth.users u ON c.owner_id = u.id
    WHERE c.id = p_company
      AND c.is_sandbox IS FALSE
      AND u.is_anonymous IS FALSE
      AND u.email_confirmed_at IS NOT NULL
      AND lower(btrim(u.email)) = lower(btrim(p_email))
  );
$$;
REVOKE ALL ON FUNCTION public.authorized_alert_recipient(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authorized_alert_recipient(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.assert_session_kind(allow_demo boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_raw_claims text;
  v_claim_val jsonb;
BEGIN
  v_raw_claims := nullif(current_setting('request.jwt.claims', true), '');
  IF v_raw_claims IS NULL THEN
    RAISE EXCEPTION 'Session unavailable' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_claim_val := v_raw_claims::jsonb -> 'is_anonymous';
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Session unavailable' USING ERRCODE = '42501';
  END;

  IF v_claim_val IS NULL OR jsonb_typeof(v_claim_val) <> 'boolean' THEN
    RAISE EXCEPTION 'Session unavailable' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM auth.users u
    WHERE u.id = auth.uid()
      AND v_claim_val = to_jsonb(u.is_anonymous)
      AND (
        (allow_demo IS TRUE AND u.is_anonymous IS TRUE)
        OR (u.is_anonymous IS FALSE AND u.email_confirmed_at IS NOT NULL)
      )
  ) THEN
    RAISE EXCEPTION 'Session unavailable' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_session_kind(boolean) FROM PUBLIC, anon, authenticated;

ALTER FUNCTION public.seed_judge_sandbox() RENAME TO seed_judge_sandbox_018;
ALTER FUNCTION public.reset_judge_sandbox() RENAME TO reset_judge_sandbox_018;
ALTER FUNCTION public.provision_user_workspace(text) RENAME TO provision_user_workspace_018;
REVOKE ALL ON FUNCTION public.seed_judge_sandbox_018(),
  public.reset_judge_sandbox_018(),
  public.provision_user_workspace_018(text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.seed_judge_sandbox() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  workspace uuid;
  vendor uuid;
BEGIN
  PERFORM public.assert_session_kind(true);
  workspace = public.seed_judge_sandbox_018();
  SELECT id INTO vendor
  FROM public.vendors
  WHERE company_id = workspace
  ORDER BY name, id
  LIMIT 1;
  IF vendor IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.purchase_orders
    WHERE company_id = workspace AND po_number = 'DEMO-100'
  ) THEN
    PERFORM public.create_purchase_order_atomic(
      workspace,
      vendor,
      'DEMO-100',
      '2027-03-01',
      30,
      true,
      10000,
      0,
      10000,
      'Synthetic invoice review fixture',
      '[{"line_number":1,"description":"Precision ring","sku":"RING-100","quantity":100,"unit":"NOS","unit_price":100,"tax_rate":0,"line_total":10000}]'::jsonb
    );
  END IF;
  RETURN workspace;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_judge_sandbox() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.assert_session_kind(true);
  RETURN public.reset_judge_sandbox_018();
END;
$$;

CREATE OR REPLACE FUNCTION public.provision_user_workspace(p_company_name text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.assert_session_kind(false);
  RETURN public.provision_user_workspace_018(p_company_name);
END;
$$;

REVOKE ALL ON FUNCTION public.seed_judge_sandbox(),
  public.reset_judge_sandbox(),
  public.provision_user_workspace(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seed_judge_sandbox(),
  public.reset_judge_sandbox(),
  public.provision_user_workspace(text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.record_confirmed_payment(
  p_company uuid,
  p_invoice uuid,
  p_request uuid,
  p_date date,
  p_amount numeric,
  p_method text,
  p_reference text,
  p_notes text
)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  prior public.invoice_payments%ROWTYPE;
BEGIN
  IF NOT public.workspace_permitted(p_company) THEN
    RAISE EXCEPTION 'Record unavailable' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.invoices
  WHERE id = p_invoice AND company_id = p_company
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Record unavailable' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO prior FROM public.invoice_payments WHERE id = p_request;
  IF FOUND THEN
    IF (
      prior.company_id, prior.invoice_id, prior.payment_date,
      prior.amount, prior.payment_mode, prior.reference_number, prior.notes
    ) IS DISTINCT FROM (
      p_company, p_invoice, p_date, p_amount, p_method, p_reference, p_notes
    ) THEN
      RAISE EXCEPTION 'Request conflict' USING ERRCODE = '23505';
    END IF;
    RETURN p_request;
  END IF;

  IF p_amount <= 0 OR round(p_amount, 2) <> p_amount OR p_date IS NULL OR p_method IS NULL THEN
    RAISE EXCEPTION 'Invalid payment' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.invoice_payments (
    id, company_id, invoice_id, payment_date, amount,
    payment_mode, reference_number, notes, status
  )
  VALUES (
    p_request, p_company, p_invoice, p_date, p_amount,
    p_method, p_reference, p_notes, 'Confirmed'
  );
  RETURN p_request;
END;
$$;
REVOKE ALL ON FUNCTION public.record_confirmed_payment(uuid, uuid, uuid, date, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_confirmed_payment(uuid, uuid, uuid, date, numeric, text, text, text) TO authenticated;

COMMIT;
