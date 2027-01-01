-- Rollback for 023_durable_ai_budgets.sql
BEGIN;

DROP FUNCTION IF EXISTS public.release_ai_concurrency_lease(uuid);
DROP FUNCTION IF EXISTS public.consume_ai_usage_budget(text, integer, integer, text, integer, integer, integer, integer, integer);
DROP TABLE IF EXISTS public.ai_provider_health;
DROP TABLE IF EXISTS public.ai_active_leases;
DROP TABLE IF EXISTS public.ai_usage_budgets;

COMMIT;
