-- ArthNex Final Critical Remediation — H-4: Shared PostgreSQL-Backed Atomic Rate Limiter
-- Forward-only, transactional, idempotent migration.
-- Eliminates process-local Map bypass across serverless instances using atomic
-- PostgreSQL row-level upserts, bounded storage cap, and expiring windows.
-- Server-only: zero PUBLIC/anon/authenticated access.

BEGIN;

CREATE TABLE IF NOT EXISTS public.api_rate_limits (
  bucket_key text PRIMARY KEY CHECK (char_length(bucket_key) >= 1 AND char_length(bucket_key) <= 128),
  window_start timestamptz NOT NULL DEFAULT now(),
  window_ms integer NOT NULL CHECK (window_ms >= 1000 AND window_ms <= 3600000),
  hit_count integer NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limits_expires_at
  ON public.api_rate_limits (expires_at);

ALTER TABLE public.api_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.api_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.check_distributed_rate_limit(
  p_bucket_key text,
  p_max_requests integer,
  p_window_ms integer
)
RETURNS TABLE (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_key text := LEFT(btrim(COALESCE(p_bucket_key, '')), 128);
  v_now timestamptz := now();
  v_window_interval interval := make_interval(secs => GREATEST(1, LEAST(3600, p_window_ms / 1000.0)));
  v_existing_count integer;
  v_existing_expires timestamptz;
  v_active_rows integer;
  v_max_bucket_rows CONSTANT integer := 50000;
BEGIN
  IF char_length(v_clean_key) = 0 OR p_max_requests IS NULL OR p_max_requests < 1 OR p_window_ms IS NULL OR p_window_ms < 1000 THEN
    RAISE EXCEPTION 'Invalid rate-limit parameters.' USING ERRCODE = '22023';
  END IF;

  -- Reap expired rows opportunistically in small bounded batches so storage stays bounded
  DELETE FROM public.api_rate_limits
  WHERE bucket_key IN (
    SELECT rl.bucket_key
    FROM public.api_rate_limits rl
    WHERE rl.expires_at <= v_now
    LIMIT 200
  );

  -- Check if bucket already exists (atomic lock via FOR UPDATE if present)
  SELECT rl.hit_count, rl.expires_at
  INTO v_existing_count, v_existing_expires
  FROM public.api_rate_limits rl
  WHERE rl.bucket_key = v_clean_key
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT count(*)::integer INTO v_active_rows FROM public.api_rate_limits;
    IF v_active_rows >= v_max_bucket_rows THEN
      -- Fail closed under key-flooding attack rather than exhausting DB storage
      RETURN QUERY SELECT false, 0, 60;
      RETURN;
    END IF;

    INSERT INTO public.api_rate_limits (
      bucket_key, window_start, window_ms, hit_count, expires_at, updated_at
    )
    VALUES (
      v_clean_key, v_now, LEAST(3600000, p_window_ms), 1, v_now + v_window_interval, v_now
    )
    ON CONFLICT (bucket_key) DO UPDATE SET
      window_start = CASE
        WHEN public.api_rate_limits.expires_at <= v_now THEN v_now
        ELSE public.api_rate_limits.window_start
      END,
      window_ms = CASE
        WHEN public.api_rate_limits.expires_at <= v_now THEN EXCLUDED.window_ms
        ELSE public.api_rate_limits.window_ms
      END,
      hit_count = CASE
        WHEN public.api_rate_limits.expires_at <= v_now THEN 1
        ELSE public.api_rate_limits.hit_count + 1
      END,
      expires_at = CASE
        WHEN public.api_rate_limits.expires_at <= v_now THEN v_now + v_window_interval
        ELSE public.api_rate_limits.expires_at
      END,
      updated_at = v_now
    RETURNING hit_count, expires_at INTO v_existing_count, v_existing_expires;

    IF v_existing_count > p_max_requests THEN
      RETURN QUERY SELECT
        false,
        0,
        GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_existing_expires - v_now)))::integer);
      RETURN;
    END IF;

    RETURN QUERY SELECT
      true,
      GREATEST(0, p_max_requests - v_existing_count),
      0;
    RETURN;
  END IF;

  -- Window expired -> reset cleanly
  IF v_existing_expires <= v_now THEN
    UPDATE public.api_rate_limits
    SET
      window_start = v_now,
      window_ms = LEAST(3600000, p_window_ms),
      hit_count = 1,
      expires_at = v_now + v_window_interval,
      updated_at = v_now
    WHERE bucket_key = v_clean_key;

    RETURN QUERY SELECT true, GREATEST(0, p_max_requests - 1), 0;
    RETURN;
  END IF;

  -- Window still active
  IF v_existing_count >= p_max_requests THEN
    RETURN QUERY SELECT
      false,
      0,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_existing_expires - v_now)))::integer);
    RETURN;
  END IF;

  UPDATE public.api_rate_limits
  SET
    hit_count = hit_count + 1,
    updated_at = v_now
  WHERE bucket_key = v_clean_key
  RETURNING hit_count INTO v_existing_count;

  RETURN QUERY SELECT true, GREATEST(0, p_max_requests - v_existing_count), 0;
END;
$$;

REVOKE ALL ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) TO service_role;

COMMIT;
