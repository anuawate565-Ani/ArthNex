-- ArthaNex V4.1 — Durable Multi-Instance Atomic AI Usage Budgets & Concurrency Leases
-- Forward-only, transactional, idempotent migration.
-- Solves serverless multi-instance budget & concurrency enforcement across Vercel Functions.
-- Server-only: zero PUBLIC / anon / authenticated access.

BEGIN;

CREATE TABLE IF NOT EXISTS public.ai_usage_budgets (
  budget_key text PRIMARY KEY CHECK (char_length(budget_key) >= 1 AND char_length(budget_key) <= 128),
  window_start timestamptz NOT NULL DEFAULT now(),
  window_ms integer NOT NULL CHECK (window_ms >= 1000 AND window_ms <= 86400000),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_budgets_expires_at
  ON public.ai_usage_budgets (expires_at);

CREATE TABLE IF NOT EXISTS public.ai_active_leases (
  lease_id uuid PRIMARY KEY,
  global_key text NOT NULL CHECK (char_length(global_key) >= 1 AND char_length(global_key) <= 128),
  session_key text NOT NULL CHECK (char_length(session_key) >= 1 AND char_length(session_key) <= 128),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_active_leases_global_expires
  ON public.ai_active_leases (global_key, expires_at);

CREATE INDEX IF NOT EXISTS idx_ai_active_leases_session_expires
  ON public.ai_active_leases (session_key, expires_at);

CREATE TABLE IF NOT EXISTS public.ai_provider_health (
  slot_id text PRIMARY KEY CHECK (char_length(slot_id) >= 1 AND char_length(slot_id) <= 32),
  quota_scope_key text NOT NULL CHECK (char_length(quota_scope_key) >= 1 AND char_length(quota_scope_key) <= 64),
  state text NOT NULL DEFAULT 'HEALTHY' CHECK (state IN ('HEALTHY', 'DEGRADED', 'OPEN', 'HALF_OPEN', 'DISABLED')),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  open_count integer NOT NULL DEFAULT 0 CHECK (open_count >= 0),
  cooldown_until timestamptz,
  disabled_reason text,
  half_open_lease_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_usage_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_active_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_health ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_usage_budgets FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ai_active_leases FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ai_provider_health FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_usage_budgets TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_active_leases TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_provider_health TO service_role;

-- Atomically checks global + session inference budgets AND global + session concurrency leases.
-- Uses a transaction-scoped advisory lock on the global bucket key so concurrent serverless
-- instances strictly serialize admission decisions (zero race-condition over-admission).
CREATE OR REPLACE FUNCTION public.consume_ai_usage_budget(
  p_session_key text,
  p_session_limit integer,
  p_session_window_ms integer,
  p_global_key text,
  p_global_limit integer,
  p_global_window_ms integer,
  p_max_session_concurrency integer DEFAULT 2,
  p_max_global_concurrency integer DEFAULT 12,
  p_lease_ttl_seconds integer DEFAULT 30
)
RETURNS TABLE (
  allowed boolean,
  denied_scope text,
  remaining_session integer,
  remaining_global integer,
  lease_id uuid,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session_key text := LEFT(btrim(COALESCE(p_session_key, '')), 128);
  v_global_key text := LEFT(btrim(COALESCE(p_global_key, '')), 128);
  v_now timestamptz := now();
  v_sess_interval interval := make_interval(secs => GREATEST(10, LEAST(86400, p_session_window_ms / 1000.0)));
  v_glob_interval interval := make_interval(secs => GREATEST(10, LEAST(86400, p_global_window_ms / 1000.0)));
  v_lease_interval interval := make_interval(secs => GREATEST(5, LEAST(120, COALESCE(p_lease_ttl_seconds, 30))));
  v_sess_used integer := 0;
  v_sess_exp timestamptz;
  v_glob_used integer := 0;
  v_glob_exp timestamptz;
  v_sess_active integer := 0;
  v_glob_active integer := 0;
  v_new_lease uuid;
  v_max_budget_rows CONSTANT integer := 50000;
BEGIN
  IF char_length(v_session_key) = 0 OR char_length(v_global_key) = 0
     OR p_session_limit IS NULL OR p_session_limit < 1
     OR p_global_limit IS NULL OR p_global_limit < 1
     OR p_session_window_ms IS NULL OR p_session_window_ms < 1000
     OR p_global_window_ms IS NULL OR p_global_window_ms < 1000
     OR COALESCE(p_max_session_concurrency, 0) < 1
     OR COALESCE(p_max_global_concurrency, 0) < 1 THEN
    RAISE EXCEPTION 'Invalid AI budget parameters.' USING ERRCODE = '22023';
  END IF;

  -- Strictly serialize admission per global budget scope across all serverless instances
  PERFORM pg_advisory_xact_lock(hashtextextended('arthnex_ai_budget:' || v_global_key, 0));

  -- Opportunistically clean expired leases and expired budget buckets
  DELETE FROM public.ai_active_leases WHERE expires_at <= v_now;
  DELETE FROM public.ai_usage_budgets
  WHERE budget_key IN (
    SELECT b.budget_key
    FROM public.ai_usage_budgets b
    WHERE b.expires_at <= v_now
    LIMIT 200
  );

  -- Read current active concurrency leases
  SELECT count(*)::integer INTO v_glob_active
  FROM public.ai_active_leases
  WHERE global_key = v_global_key AND expires_at > v_now;

  SELECT count(*)::integer INTO v_sess_active
  FROM public.ai_active_leases
  WHERE session_key = v_session_key AND expires_at > v_now;

  -- Read current global window usage
  SELECT b.used_count, b.expires_at INTO v_glob_used, v_glob_exp
  FROM public.ai_usage_budgets b
  WHERE b.budget_key = v_global_key;
  IF NOT FOUND OR v_glob_exp <= v_now THEN
    v_glob_used := 0;
    v_glob_exp := v_now + v_glob_interval;
  END IF;

  -- Read current session window usage
  SELECT b.used_count, b.expires_at INTO v_sess_used, v_sess_exp
  FROM public.ai_usage_budgets b
  WHERE b.budget_key = v_session_key;
  IF NOT FOUND OR v_sess_exp <= v_now THEN
    v_sess_used := 0;
    v_sess_exp := v_now + v_sess_interval;
  END IF;

  -- 1. Global concurrency cap
  IF v_glob_active >= p_max_global_concurrency THEN
    RETURN QUERY SELECT
      false,
      'global_concurrency'::text,
      GREATEST(0, p_session_limit - v_sess_used),
      GREATEST(0, p_global_limit - v_glob_used),
      NULL::uuid,
      5;
    RETURN;
  END IF;

  -- 2. Session concurrency cap
  IF v_sess_active >= p_max_session_concurrency THEN
    RETURN QUERY SELECT
      false,
      'session_concurrency'::text,
      GREATEST(0, p_session_limit - v_sess_used),
      GREATEST(0, p_global_limit - v_glob_used),
      NULL::uuid,
      3;
    RETURN;
  END IF;

  -- 3. Global budget cap
  IF v_glob_used >= p_global_limit THEN
    RETURN QUERY SELECT
      false,
      'global'::text,
      GREATEST(0, p_session_limit - v_sess_used),
      0,
      NULL::uuid,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_glob_exp - v_now)))::integer);
    RETURN;
  END IF;

  -- 4. Session budget cap
  IF v_sess_used >= p_session_limit THEN
    RETURN QUERY SELECT
      false,
      'session'::text,
      0,
      GREATEST(0, p_global_limit - v_glob_used),
      NULL::uuid,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_sess_exp - v_now)))::integer);
    RETURN;
  END IF;

  -- Storage flooding safety guard
  IF (SELECT count(*)::integer FROM public.ai_usage_budgets) >= v_max_budget_rows THEN
    RETURN QUERY SELECT false, 'global'::text, 0, 0, NULL::uuid, 60;
    RETURN;
  END IF;

  -- Atomically increment global and session buckets
  INSERT INTO public.ai_usage_budgets (budget_key, window_start, window_ms, used_count, expires_at, updated_at)
  VALUES (v_global_key, v_now, LEAST(86400000, p_global_window_ms), 1, v_now + v_glob_interval, v_now)
  ON CONFLICT (budget_key) DO UPDATE SET
    window_start = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN v_now ELSE public.ai_usage_budgets.window_start END,
    window_ms = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN EXCLUDED.window_ms ELSE public.ai_usage_budgets.window_ms END,
    used_count = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN 1 ELSE public.ai_usage_budgets.used_count + 1 END,
    expires_at = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN v_now + v_glob_interval ELSE public.ai_usage_budgets.expires_at END,
    updated_at = v_now
  RETURNING used_count INTO v_glob_used;

  INSERT INTO public.ai_usage_budgets (budget_key, window_start, window_ms, used_count, expires_at, updated_at)
  VALUES (v_session_key, v_now, LEAST(86400000, p_session_window_ms), 1, v_now + v_sess_interval, v_now)
  ON CONFLICT (budget_key) DO UPDATE SET
    window_start = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN v_now ELSE public.ai_usage_budgets.window_start END,
    window_ms = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN EXCLUDED.window_ms ELSE public.ai_usage_budgets.window_ms END,
    used_count = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN 1 ELSE public.ai_usage_budgets.used_count + 1 END,
    expires_at = CASE WHEN public.ai_usage_budgets.expires_at <= v_now THEN v_now + v_sess_interval ELSE public.ai_usage_budgets.expires_at END,
    updated_at = v_now
  RETURNING used_count INTO v_sess_used;

  -- Record bounded active concurrency lease
  v_new_lease := gen_random_uuid();
  INSERT INTO public.ai_active_leases (lease_id, global_key, session_key, expires_at, created_at)
  VALUES (v_new_lease, v_global_key, v_session_key, v_now + v_lease_interval, v_now);

  RETURN QUERY SELECT
    true,
    NULL::text,
    GREATEST(0, p_session_limit - v_sess_used),
    GREATEST(0, p_global_limit - v_glob_used),
    v_new_lease,
    0;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_ai_concurrency_lease(
  p_lease_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF p_lease_id IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.ai_active_leases WHERE lease_id = p_lease_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_ai_usage_budget(text, integer, integer, text, integer, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_ai_concurrency_lease(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.consume_ai_usage_budget(text, integer, integer, text, integer, integer, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ai_concurrency_lease(uuid) TO service_role;

COMMIT;
