-- ArthNex Security Remediation Round 2 (Migration 017): Verified Email Enforcement
-- Forward-only, transactional, idempotent migration.
-- Leaves migrations 001-016 completely untouched.
--
-- AUD-H-02:
--   Replaces public.provision_user_workspace(text) to additionally enforce that the
--   calling user's auth.users.email_confirmed_at column is NOT NULL (fail-closed 42501).
--   Anonymous demo sessions remain strictly rejected here and continue using only
--   seed_judge_sandbox() for isolated synthetic workspaces.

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
  v_email_confirmed_at timestamptz;
  v_clean_name text;
  v_company_id uuid;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to provision a workspace.'
      USING ERRCODE = '42501';
  END IF;

  -- Fail-closed check #1: verify JWT claim `is_anonymous` is explicitly false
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

  -- Fail-closed check #2: verify underlying auth.users row is non-anonymous AND email-confirmed
  SELECT u.is_anonymous, u.email_confirmed_at
  INTO v_user_is_anon, v_email_confirmed_at
  FROM auth.users u
  WHERE u.id = v_uid;

  IF v_user_is_anon IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Only verified non-anonymous accounts may provision production workspaces.'
      USING ERRCODE = '42501';
  END IF;

  IF v_email_confirmed_at IS NULL THEN
    RAISE EXCEPTION 'Email verification is required before provisioning a production workspace.'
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
