-- Final Critical Remediation (H-4): Distributed Rate Limiter pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..013.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(8);

-- 1. Table inaccessible to anon and authenticated
SELECT is(
  has_table_privilege('anon', 'public.api_rate_limits', 'SELECT')
  OR has_table_privilege('authenticated', 'public.api_rate_limits', 'SELECT')
  OR has_table_privilege('authenticated', 'public.api_rate_limits', 'INSERT'),
  false,
  '1. api_rate_limits table is locked from anon and authenticated'
);

-- 2. RPC inaccessible to anon and authenticated
SELECT is(
  has_function_privilege('anon', 'public.check_distributed_rate_limit(text,integer,integer)'::regprocedure, 'EXECUTE')
  OR has_function_privilege('authenticated', 'public.check_distributed_rate_limit(text,integer,integer)'::regprocedure, 'EXECUTE'),
  false,
  '2. check_distributed_rate_limit RPC is locked from anon and authenticated'
);

-- 3. First hit allowed with remaining = 1 for max=2
SELECT is(
  (SELECT (allowed = true AND remaining = 1 AND retry_after_seconds = 0)
   FROM public.check_distributed_rate_limit('test:bucket:alpha', 2, 60000)),
  true,
  '3. First request allowed with remaining=1'
);

-- 4. Second hit allowed with remaining = 0
SELECT is(
  (SELECT (allowed = true AND remaining = 0 AND retry_after_seconds = 0)
   FROM public.check_distributed_rate_limit('test:bucket:alpha', 2, 60000)),
  true,
  '4. Second request allowed with remaining=0'
);

-- 5. Third hit denied with positive retry_after_seconds
SELECT is(
  (SELECT (allowed = false AND remaining = 0 AND retry_after_seconds >= 1)
   FROM public.check_distributed_rate_limit('test:bucket:alpha', 2, 60000)),
  true,
  '5. Third request denied with retry_after_seconds >= 1'
);

-- 6. Expired window resets cleanly and allows next request
UPDATE public.api_rate_limits
SET expires_at = now() - interval '1 second'
WHERE bucket_key = 'test:bucket:alpha';

SELECT is(
  (SELECT (allowed = true AND remaining = 1 AND retry_after_seconds = 0)
   FROM public.check_distributed_rate_limit('test:bucket:alpha', 2, 60000)),
  true,
  '6. Expired window resets cleanly and allows request again'
);

-- 7. Empty key rejected
SELECT throws_ok(
  $$ SELECT * FROM public.check_distributed_rate_limit('   ', 5, 60000) $$,
  '22023', NULL,
  '7. Blank bucket key rejected with 22023'
);

-- 8. Invalid max_requests or window_ms rejected
SELECT throws_ok(
  $$ SELECT * FROM public.check_distributed_rate_limit('test:bucket:bad', 0, 500) $$,
  '22023', NULL,
  '8. Invalid max_requests / window_ms rejected with 22023'
);

SELECT * FROM finish();
ROLLBACK;