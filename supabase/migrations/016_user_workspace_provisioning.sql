-- ArthNex Master Finalization (Migration 016): Authenticated User Workspace Provisioning
-- Forward-only, transactional, idempotent migration.
-- Leaves migrations 001-015 completely untouched.
--
-- Why this migration exists:
--   Migration 003 sets companies_insert_authenticated WITH CHECK (false) so no client
--   role can directly insert non-sandbox companies or spoof is_sandbox / owner_id.
--   This SECURITY DEFINER RPC provides the single safe, fail-closed path for verified
--   non-anonymous users to provision their own isolated, empty workspace (is_sandbox = false)
--   idempotently per user, without touching the Judge Demo template or any other tenant.
--   Note: Intentionally does NOT add a global unique index on (owner_id) WHERE is_sandbox = false
--   so existing multi-company admin/test ownership remains valid; concurrency safety for
--   self-service provisioning is enforced via pg_advisory_xact_lock per user.

BEGIN;

CREATE OR REPLACE FUNCTION public.provision_user_workspace(p_company_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_jwt_claims text;
  v_is_anon_claim text;
  v_user_is_anon boolean;
  v_clean_name text;
  v_company_id uuid;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to provision a workspace.'
      USING ERRCODE = '42501';
  END IF;

  -- Fail-closed check #1: verify JWT claim `is_anonymous` is explicitly false
  -- (works on both full Supabase GoTrue and standalone PostgreSQL pgTAP harnesses).
  v_jwt_claims := NULLIF(current_setting('request.jwt.claims', true), '');
  IF v_jwt_claims IS NULL THEN
    RAISE EXCEPTION 'Missing JWT claims; cannot provision workspace.'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_is_anon_claim := v_jwt_claims::jsonb ->> 'is_anonymous';
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Malformed JWT claims; cannot provision workspace.'
      USING ERRCODE = '42501';
  END;

  IF lower(COALESCE(v_is_anon_claim, 'true')) <> 'false' THEN
    RAISE EXCEPTION 'Anonymous sessions cannot provision production workspaces.'
      USING ERRCODE = '42501';
  END IF;

  -- Fail-closed check #2: verify underlying auth.users row is explicitly non-anonymous
  SELECT u.is_anonymous
  INTO v_user_is_anon
  FROM auth.users u
  WHERE u.id = v_uid;

  IF v_user_is_anon IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Only verified non-anonymous accounts may provision production workspaces.'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize concurrent self-service provisioning attempts per user
  PERFORM pg_advisory_xact_lock(hashtext('provision_ws:' || v_uid::text));

  -- Idempotent return if this user already owns a non-sandbox workspace
  SELECT id
  INTO v_company_id
  FROM public.companies
  WHERE owner_id = v_uid
    AND is_sandbox = false
  ORDER BY created_at ASC, id ASC
  LIMIT 1;

  IF v_company_id IS NOT NULL THEN
    RETURN v_company_id;
  END IF;

  v_clean_name := btrim(COALESCE(p_company_name, ''));
  IF char_length(v_clean_name) < 2 OR char_length(v_clean_name) > 120 THEN
    RAISE EXCEPTION 'Company name must be between 2 and 120 characters.'
      USING ERRCODE = '22023';
  END IF;

  -- Prevent impersonating the reserved public demo template label
  IF v_clean_name ILIKE '%(Demo)%' OR v_clean_name ILIKE '%(Judge Sandbox)%' THEN
    RAISE EXCEPTION 'Company name cannot use reserved demo labels.'
      USING ERRCODE = '22023';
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
  VALUES (
    v_uid,
    false,
    v_clean_name,
    'ITA_2025_37_2_G',
    25.168,
    0.00,
    NULL
  )
  RETURNING id INTO v_company_id;

  RETURN v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.provision_user_workspace(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.provision_user_workspace(text) TO authenticated;

COMMIT;
