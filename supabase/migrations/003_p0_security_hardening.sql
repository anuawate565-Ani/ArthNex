-- P0 Finding 1 Security Hardening: Prevent companies.is_sandbox & owner_id escalation
-- Additive, idempotent migration. Leaves 001_initial_schema.sql and 002_rls_security.sql intact.
--
-- Rollback SQL (run only after reverting any dependent checks):
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_guard_companies_immutable_columns ON public.companies;
--   DROP FUNCTION IF EXISTS public.guard_companies_immutable_columns();
--   DROP POLICY IF EXISTS "companies_insert_authenticated" ON public.companies;
--   CREATE POLICY "companies_insert_authenticated"
--     ON public.companies
--     FOR INSERT
--     TO authenticated
--     WITH CHECK (owner_id IS NOT NULL AND owner_id = (SELECT auth.uid()));
--   COMMIT;

BEGIN;

-- 1. Fail-closed INSERT policy: reject all direct client INSERTs on public.companies
-- regardless of JWT claims. Sandboxes are created exclusively via SECURITY DEFINER
-- RPCs (seed_judge_sandbox / reset_judge_sandbox) whose owner has RLS bypass privileges.
DROP POLICY IF EXISTS "companies_insert_authenticated" ON public.companies;

CREATE POLICY "companies_insert_authenticated"
  ON public.companies
  FOR INSERT
  TO authenticated
  WITH CHECK (false);

-- 2. Lock is_sandbox and owner_id immutable on UPDATE for anon/authenticated roles.
-- SECURITY INVOKER + current_user check ensures SECURITY DEFINER RPCs
-- and service_role remain unaffected, while direct client UPDATEs attempting to
-- mutate is_sandbox or owner_id fail with 42501.
CREATE OR REPLACE FUNCTION public.guard_companies_immutable_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF NEW.is_sandbox IS DISTINCT FROM OLD.is_sandbox
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION
        'Insufficient privilege: is_sandbox and owner_id cannot be modified by client roles.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_companies_immutable_columns ON public.companies;

CREATE TRIGGER trg_guard_companies_immutable_columns
BEFORE UPDATE ON public.companies
FOR EACH ROW
EXECUTE FUNCTION public.guard_companies_immutable_columns();

COMMIT;
