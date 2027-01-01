-- Final Hardening M-02: Durable Notification Retry Queue pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..010.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(14);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '77777777-7777-4777-8777-00000000000a',
  'authenticated', 'authenticated', 'm02-user@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), true
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES ('c7777777-0000-4000-8000-000000000001', '77777777-7777-4777-8777-00000000000a', false, 'M02 Co');

INSERT INTO public.vendors (id, company_id, name, enterprise_tier, activity_type)
VALUES ('d7777777-0000-4000-8000-000000000011', 'c7777777-0000-4000-8000-000000000001', 'M02 Vendor', 'Micro', 'Manufacturing');

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days)
VALUES
  ('e7777777-0000-4000-8000-000000000051', 'c7777777-0000-4000-8000-000000000001', 'd7777777-0000-4000-8000-000000000011', 'M02-INV-1', 100000, '2027-02-10', true, 45),
  ('e7777777-0000-4000-8000-000000000052', 'c7777777-0000-4000-8000-000000000001', 'd7777777-0000-4000-8000-000000000011', 'M02-INV-2', 200000, '2027-02-10', true, 45);

-- 1. Authenticated / anon cannot read or write queue table
SELECT is(
  has_table_privilege('anon', 'public.notification_retry_queue', 'SELECT')
  OR has_table_privilege('authenticated', 'public.notification_retry_queue', 'SELECT')
  OR has_table_privilege('authenticated', 'public.notification_retry_queue', 'INSERT'),
  false,
  '1. Queue table is inaccessible to anon and authenticated roles'
);

-- 2. Authenticated / anon cannot execute queue RPCs
SELECT is(
  has_function_privilege('anon', 'public.claim_notification_retry_batch(integer,integer)'::regprocedure, 'EXECUTE')
  OR has_function_privilege('authenticated', 'public.claim_notification_retry_batch(integer,integer)'::regprocedure, 'EXECUTE')
  OR has_function_privilege('authenticated', 'public.enqueue_notification_retry(text,uuid,uuid,text,text,date,text,timestamptz,text,integer,text,integer)'::regprocedure, 'EXECUTE'),
  false,
  '2. Queue RPCs are inaccessible to anon and authenticated roles'
);

-- 3. Idempotent enqueue returns same ID and creates exactly 1 row
DO $$ BEGIN PERFORM set_config('m02.q1', public.enqueue_notification_retry(
  'alert:c777:e777-1:5-day',
  'c7777777-0000-4000-8000-000000000001',
  'e7777777-0000-4000-8000-000000000051',
  'msme_deadline_alert_5d',
  '5-day',
  '2027-03-23',
  'pending',
  now() - interval '5 seconds',
  'provider_rate_limited',
  429,
  'HTTP_429',
  5
)::text, true); END $$;

SELECT is(
  public.enqueue_notification_retry(
    'alert:c777:e777-1:5-day',
    'c7777777-0000-4000-8000-000000000001',
    'e7777777-0000-4000-8000-000000000051',
    'msme_deadline_alert_5d',
    '5-day',
    '2027-03-23',
    'pending',
    now(),
    'provider_rate_limited',
    429,
    'HTTP_429',
    5
  )::text,
  current_setting('m02.q1'),
  '3. Duplicate enqueue with same idempotency_key returns existing row ID'
);

SELECT is(
  (SELECT count(*)::int FROM public.notification_retry_queue WHERE idempotency_key = 'alert:c777:e777-1:5-day'),
  1,
  '4. Exactly one queue row exists for repeated idempotency_key'
);

-- 5. Atomic claim returns fresh UUID token and increments attempt_count
CREATE TEMP TABLE _m02_claim1 AS
SELECT * FROM public.claim_notification_retry_batch(10, 120);

SELECT is(
  (SELECT count(*)::int FROM _m02_claim1 WHERE id = current_setting('m02.q1')::uuid AND attempt_count = 1 AND worker_claim_token IS NOT NULL),
  1,
  '5. claim_notification_retry_batch atomically claims due job with claim token'
);

-- 6. Second claim immediately after finds 0 rows (active lease protects job)
SELECT is(
  (SELECT count(*)::int FROM public.claim_notification_retry_batch(10, 120)),
  0,
  '6. Active lease prevents duplicate concurrent claiming'
);

-- 7. Stale wrong token cannot finalize delivered
SELECT is(
  public.finalize_notification_retry_delivered(
    current_setting('m02.q1')::uuid,
    '00000000-0000-4000-8000-999999999999'::uuid,
    'msg-stale'
  ),
  'lost_ownership',
  '7. Wrong/stale claim token is rejected with lost_ownership'
);

-- 8. Expire lease manually -> recovery reclaims with a NEW claim token
UPDATE public.notification_retry_queue
SET lease_expires_at = now() - interval '5 seconds'
WHERE id = current_setting('m02.q1')::uuid;

CREATE TEMP TABLE _m02_claim2 AS
SELECT * FROM public.claim_notification_retry_batch(10, 120);

SELECT is(
  (SELECT (c2.attempt_count = 2 AND c2.worker_claim_token IS DISTINCT FROM c1.worker_claim_token)
   FROM _m02_claim2 c2 CROSS JOIN _m02_claim1 c1),
  true,
  '8. Expired lease recovers with incremented attempt_count and rotated token'
);

-- 9. Old claim token from claim1 cannot fail/clobber claim2
SELECT is(
  public.finalize_notification_retry_failure(
    current_setting('m02.q1')::uuid,
    (SELECT worker_claim_token FROM _m02_claim1),
    'dead_letter',
    NULL,
    'provider_rejected_4xx',
    400,
    'STALE'
  ),
  'lost_ownership',
  '9. Stale worker token cannot transition newer worker claim to dead_letter'
);

-- 10. Current claim token moves job to delivery_unknown (ambiguous timeout)
SELECT is(
  public.finalize_notification_retry_failure(
    current_setting('m02.q1')::uuid,
    (SELECT worker_claim_token FROM _m02_claim2),
    'delivery_unknown',
    NULL,
    'provider_ambiguous_timeout',
    NULL,
    'ABORT_TIMEOUT'
  ),
  'updated',
  '10. Current worker can quarantine ambiguous timeout as delivery_unknown'
);

-- 11. delivery_unknown jobs are NOT automatically reclaimed
SELECT is(
  (SELECT count(*)::int FROM public.claim_notification_retry_batch(10, 120)),
  0,
  '11. delivery_unknown jobs are excluded from automatic retry claiming'
);

-- 12. Operator reconciliation with short note fails
SELECT throws_ok(
  $$ SELECT public.reconcile_notification_delivery_unknown(current_setting('m02.q1')::uuid, 'delivered', 'ok') $$,
  'P0001', NULL,
  '12. Operator reconciliation requires note >= 8 characters'
);

-- 13. Operator reconciliation marks delivery_unknown as delivered
SELECT is(
  public.reconcile_notification_delivery_unknown(
    current_setting('m02.q1')::uuid,
    'delivered',
    'Verified delivery in Brevo dashboard log'
  ),
  'reconciled',
  '13. Operator reconciliation transitions delivery_unknown to delivered'
);

-- 14. Metrics RPC reports accurate counts with no PII
SELECT is(
  (SELECT (delivered_count = 1 AND delivery_unknown_count = 0 AND latest_failure_category = 'provider_ambiguous_timeout')
   FROM public.get_notification_queue_metrics('c7777777-0000-4000-8000-000000000001')),
  true,
  '14. Queue metrics RPC reports accurate delivered/unknown counts and failure category'
);

SELECT * FROM finish();
ROLLBACK;
