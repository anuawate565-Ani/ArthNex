-- Rollback for 016_user_workspace_provisioning.sql
-- Safe rollback: drops the provisioning RPC WITHOUT deleting any user-owned company rows.

BEGIN;

DROP FUNCTION IF EXISTS public.provision_user_workspace(text);

COMMIT;
