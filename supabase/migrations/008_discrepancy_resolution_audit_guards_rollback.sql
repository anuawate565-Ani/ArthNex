-- Rollback for 008_discrepancy_resolution_audit_guards.sql
-- Removes only objects created by migration 008.
-- Does NOT modify or delete any business data.
-- NOT APPLIED to the existing persistent local DB or hosted Supabase.

BEGIN;

DROP FUNCTION IF EXISTS public.resolve_invoice_discrepancy_atomic(uuid, uuid, uuid, text, text, uuid);

DROP TRIGGER IF EXISTS trg_guard_discrepancy_integrity ON public.invoice_discrepancies;
DROP FUNCTION IF EXISTS public.guard_discrepancy_integrity();

COMMIT;
