-- Rollback for 014_targeted_remediation_guards.sql
-- Restores migration 013/012 function definitions and ACLs cleanly.

BEGIN;

DROP FUNCTION IF EXISTS public.reconcile_notification_delivery_unknown_scoped(uuid, uuid, text, text);

DROP FUNCTION IF EXISTS public.finalize_notification_retry_failure_scoped(
  uuid, uuid, uuid, text, timestamptz, text, integer, text, text, text
);

CREATE FUNCTION public.finalize_notification_retry_failure_scoped(
  p_id uuid,
  p_company_id uuid,
  p_claim_token uuid,
  p_next_status text,
  p_next_attempt_at timestamptz,
  p_failure_category text,
  p_http_status integer DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_cancelled_reason text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated uuid;
BEGIN
  IF p_next_status NOT IN ('pending', 'dead_letter', 'delivery_unknown', 'cancelled') THEN
    RAISE EXCEPTION 'Invalid failure transition status: %', p_next_status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.notification_retry_queue
  SET
    status = p_next_status,
    next_attempt_at = CASE WHEN p_next_status = 'pending' THEN COALESCE(p_next_attempt_at, now() + interval '60 seconds') ELSE next_attempt_at END,
    last_failure_category = LEFT(p_failure_category, 64),
    last_http_status = p_http_status,
    last_error_code = LEFT(p_error_code, 64),
    cancelled_reason = CASE WHEN p_next_status = 'cancelled' THEN LEFT(COALESCE(p_cancelled_reason, p_failure_category), 120) ELSE cancelled_reason END,
    external_request_started_at = CASE WHEN p_next_status IN ('pending', 'cancelled') THEN NULL ELSE external_request_started_at END,
    worker_claim_token = NULL,
    lease_expires_at = NULL,
    updated_at = now()
  WHERE id = p_id
    AND company_id = p_company_id
    AND status = 'processing'
    AND worker_claim_token = p_claim_token
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN 'lost_ownership';
  END IF;
  RETURN 'updated';
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_notification_delivery(
  p_idempotency_key text,
  p_company_id uuid,
  p_invoice_id uuid,
  p_notification_type text,
  p_alert_tier text,
  p_as_of_date date,
  p_max_attempts integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
  outcome text,
  id uuid,
  attempt_count integer,
  max_attempts integer,
  worker_claim_token uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := now();
  v_lease interval := make_interval(secs => GREATEST(30, LEAST(600, COALESCE(p_lease_seconds, 120))));
  v_max integer := GREATEST(1, LEAST(10, COALESCE(p_max_attempts, 5)));
  v_row public.notification_retry_queue%ROWTYPE;
  v_new_token uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.notification_retry_queue (
    idempotency_key, company_id, invoice_id, notification_type, alert_tier,
    as_of_date, status, attempt_count, max_attempts, next_attempt_at,
    lease_expires_at, worker_claim_token, updated_at
  )
  VALUES (
    p_idempotency_key, p_company_id, p_invoice_id, p_notification_type, p_alert_tier,
    p_as_of_date, 'processing', 1, v_max, v_now,
    v_now + v_lease, v_new_token, v_now
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
    RETURN;
  END IF;

  SELECT * INTO v_row
  FROM public.notification_retry_queue q
  WHERE q.idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF v_row.status IN ('delivered', 'delivery_unknown', 'dead_letter', 'cancelled') THEN
    RETURN QUERY SELECT v_row.status, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.status = 'pending' THEN
    IF v_row.next_attempt_at > v_now THEN
      RETURN QUERY SELECT 'pending_backoff'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
      RETURN;
    END IF;
    IF v_row.attempt_count >= v_row.max_attempts THEN
      UPDATE public.notification_retry_queue
      SET status = 'dead_letter', last_failure_category = COALESCE(last_failure_category, 'max_attempts_exhausted'), updated_at = v_now
      WHERE notification_retry_queue.id = v_row.id;
      RETURN QUERY SELECT 'dead_letter'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
      RETURN;
    END IF;
    UPDATE public.notification_retry_queue
    SET
      status = 'processing',
      attempt_count = notification_retry_queue.attempt_count + 1,
      worker_claim_token = v_new_token,
      lease_expires_at = v_now + v_lease,
      external_request_started_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id
    RETURNING * INTO v_row;
    RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
    RETURN;
  END IF;

  IF v_row.lease_expires_at IS NOT NULL AND v_row.lease_expires_at > v_now THEN
    RETURN QUERY SELECT 'processing'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.external_request_started_at IS NOT NULL THEN
    UPDATE public.notification_retry_queue
    SET
      status = 'delivery_unknown',
      last_failure_category = 'lease_expired_after_request_started',
      worker_claim_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id;
    RETURN QUERY SELECT 'delivery_unknown'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.attempt_count >= v_row.max_attempts THEN
    UPDATE public.notification_retry_queue
    SET
      status = 'dead_letter',
      last_failure_category = 'lease_expired_max_attempts',
      worker_claim_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
    WHERE notification_retry_queue.id = v_row.id;
    RETURN QUERY SELECT 'dead_letter'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.notification_retry_queue
  SET
    status = 'processing',
    attempt_count = notification_retry_queue.attempt_count + 1,
    worker_claim_token = v_new_token,
    lease_expires_at = v_now + v_lease,
    updated_at = v_now
  WHERE notification_retry_queue.id = v_row.id
  RETURNING * INTO v_row;
  RETURN QUERY SELECT 'claimed'::text, v_row.id, v_row.attempt_count, v_row.max_attempts, v_row.worker_claim_token;
END;
$$;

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

  DELETE FROM public.api_rate_limits
  WHERE bucket_key IN (
    SELECT rl.bucket_key
    FROM public.api_rate_limits rl
    WHERE rl.expires_at <= v_now
    LIMIT 200
  );

  SELECT rl.hit_count, rl.expires_at
  INTO v_existing_count, v_existing_expires
  FROM public.api_rate_limits rl
  WHERE rl.bucket_key = v_clean_key
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT count(*)::integer INTO v_active_rows FROM public.api_rate_limits;
    IF v_active_rows >= v_max_bucket_rows THEN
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
      RETURN QUERY SELECT false, 0, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_existing_expires - v_now)))::integer);
      RETURN;
    END IF;

    RETURN QUERY SELECT true, GREATEST(0, p_max_requests - v_existing_count), 0;
    RETURN;
  END IF;

  IF v_existing_expires <= v_now THEN
    UPDATE public.api_rate_limits
    SET window_start = v_now, window_ms = LEAST(3600000, p_window_ms), hit_count = 1, expires_at = v_now + v_window_interval, updated_at = v_now
    WHERE bucket_key = v_clean_key;
    RETURN QUERY SELECT true, GREATEST(0, p_max_requests - 1), 0;
    RETURN;
  END IF;

  IF v_existing_count >= p_max_requests THEN
    RETURN QUERY SELECT false, 0, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_existing_expires - v_now)))::integer);
    RETURN;
  END IF;

  UPDATE public.api_rate_limits
  SET hit_count = hit_count + 1, updated_at = v_now
  WHERE bucket_key = v_clean_key
  RETURNING hit_count INTO v_existing_count;

  RETURN QUERY SELECT true, GREATEST(0, p_max_requests - v_existing_count), 0;
END;
$$;

-- Restore migration 010/013 service_role grants
REVOKE ALL ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_notification_delivery(text, uuid, uuid, text, text, date, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_failure_scoped(uuid, uuid, uuid, text, timestamptz, text, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.enqueue_notification_retry(text, uuid, uuid, text, text, date, text, timestamptz, text, integer, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_delivered(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_notification_retry_failure(uuid, uuid, text, timestamptz, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_notification_delivery_unknown(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) TO service_role;

COMMIT;
