-- Rollback for 012_distributed_rate_limit.sql

BEGIN;

DROP FUNCTION IF EXISTS public.check_distributed_rate_limit(text, integer, integer);
DROP TABLE IF EXISTS public.api_rate_limits;

COMMIT;
