-- pgTAP suite for 023_durable_ai_budgets.sql
BEGIN;
SELECT plan(10);

SELECT has_table('public', 'ai_usage_budgets', 'ai_usage_budgets table exists');
SELECT has_table('public', 'ai_active_leases', 'ai_active_leases table exists');
SELECT has_table('public', 'ai_provider_health', 'ai_provider_health table exists');

SELECT has_function(
  'public',
  'consume_ai_usage_budget',
  ARRAY['text','integer','integer','text','integer','integer','integer','integer','integer'],
  'consume_ai_usage_budget RPC exists'
);
SELECT has_function(
  'public',
  'release_ai_concurrency_lease',
  ARRAY['uuid'],
  'release_ai_concurrency_lease RPC exists'
);

-- Verify anon and authenticated cannot invoke server-only budget RPCs or read tables
SELECT throws_ok(
  $$SET LOCAL ROLE anon; SELECT * FROM public.ai_usage_budgets;$$,
  '42501',
  NULL,
  'anon role cannot read ai_usage_budgets'
);
SELECT throws_ok(
  $$SET LOCAL ROLE authenticated; SELECT * FROM public.consume_ai_usage_budget('s1', 2, 60000, 'g1', 5, 60000, 1, 2, 30);$$,
  '42501',
  NULL,
  'authenticated role cannot execute consume_ai_usage_budget'
);

-- Functional admission, concurrency cap, release, and global budget exhaustion
DO $$
DECLARE
  r1 record;
  r2 record;
  r3 record;
BEGIN
  SELECT * INTO r1 FROM public.consume_ai_usage_budget('pgtap:sess:1', 2, 60000, 'pgtap:glob:1', 2, 60000, 1, 2, 30);
  IF NOT r1.allowed OR r1.lease_id IS NULL OR r1.remaining_session <> 1 OR r1.remaining_global <> 1 THEN
    RAISE EXCEPTION 'First admission failed: %', r1;
  END IF;

  -- Second concurrent call from same session hits session_concurrency
  SELECT * INTO r2 FROM public.consume_ai_usage_budget('pgtap:sess:1', 2, 60000, 'pgtap:glob:1', 2, 60000, 1, 2, 30);
  IF r2.allowed OR r2.denied_scope <> 'session_concurrency' THEN
    RAISE EXCEPTION 'Expected session_concurrency block, got: %', r2;
  END IF;

  -- Release lease -> next call succeeds and exhausts global budget
  PERFORM public.release_ai_concurrency_lease(r1.lease_id);
  SELECT * INTO r3 FROM public.consume_ai_usage_budget('pgtap:sess:1', 2, 60000, 'pgtap:glob:1', 2, 60000, 1, 2, 30);
  IF NOT r3.allowed OR r3.remaining_global <> 0 THEN
    RAISE EXCEPTION 'Expected post-release admission to exhaust global budget: %', r3;
  END IF;
  PERFORM public.release_ai_concurrency_lease(r3.lease_id);
END $$;

SELECT is(
  (SELECT allowed FROM public.consume_ai_usage_budget('pgtap:sess:2', 5, 60000, 'pgtap:glob:1', 2, 60000, 2, 2, 30)),
  false,
  'global budget blocks a new session once exhausted'
);

SELECT is(
  (SELECT denied_scope FROM public.consume_ai_usage_budget('pgtap:sess:2', 5, 60000, 'pgtap:glob:1', 2, 60000, 2, 2, 30)),
  'global',
  'denied_scope reports global when global budget is exhausted'
);

SELECT is(
  (SELECT count(*)::integer FROM public.ai_active_leases WHERE global_key = 'pgtap:glob:1'),
  0,
  'all test leases released cleanly'
);

SELECT * FROM finish();
ROLLBACK;
