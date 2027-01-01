-- ArthNex Targeted Remediation Round (Migration 014) pgTAP Suite
-- Covers A2, A3, A4, B1, J.
-- Execute ONLY against an isolated disposable DB after migrations 001..014.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(10);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES
  ('00000000-0000-0000-0000-000000000000','14141414-1414-4141-8141-00000000000a','authenticated','authenticated','tr-a@test','x',now(),'{}','{}',now(),now(),false),
  ('00000000-0000-0000-0000-000000000000','14141414-1414-4141-8141-00000000000b','authenticated','authenticated','tr-b@test','x',now(),'{}','{}',now(),now(),false)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES
  ('c1414141-0000-4000-8000-000000000001','14141414-1414-4141-8141-00000000000a',false,'TR Co A'),
  ('c1414141-0000-4000-8000-000000000002','14141414-1414-4141-8141-00000000000b',false,'TR Co B');

INSERT INTO public.vendors (id, company_id, name, enterprise_tier, activity_type)
VALUES
  ('d1414141-0000-4000-8000-000000000011','c1414141-0000-4000-8000-000000000001','TR Vendor A','Micro','Manufacturing'),
  ('d1414141-0000-4000-8000-000000000012','c1414141-0000-4000-8000-000000000002','TR Vendor B','Micro','Manufacturing');

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days)
VALUES
  ('e1414141-0000-4000-8000-000000000051','c1414141-0000-4000-8000-000000000001','d1414141-0000-4000-8000-000000000011','TR-A-1',100000,'2027-02-10',true,45),
  ('e1414141-0000-4000-8000-000000000052','c1414141-0000-4000-8000-000000000002','d1414141-0000-4000-8000-000000000012','TR-B-1',100000,'2027-02-10',true,45);

-- 1. A2: Legacy unscoped enqueue_notification_retry revoked from service_role
SELECT is(
  has_function_privilege('service_role', 'public.enqueue_notification_retry(text,uuid,uuid,text,text,date,text,timestamptz,text,integer,text,integer)'::regprocedure, 'EXECUTE'),
  false,
  '1. service_role cannot execute legacy enqueue_notification_retry'
);

-- 2. A2: Legacy unscoped finalize_notification_retry_delivered/failure revoked from service_role
SELECT is(
  has_function_privilege('service_role', 'public.finalize_notification_retry_delivered(uuid,uuid,text)'::regprocedure, 'EXECUTE')
  OR has_function_privilege('service_role', 'public.finalize_notification_retry_failure(uuid,uuid,text,timestamptz,text,integer,text)'::regprocedure, 'EXECUTE'),
  false,
  '2. service_role cannot execute legacy unscoped finalize RPCs'
);

-- 3. J: Legacy unscoped reconcile_notification_delivery_unknown revoked from service_role
SELECT is(
  has_function_privilege('service_role', 'public.reconcile_notification_delivery_unknown(uuid,text,text)'::regprocedure, 'EXECUTE'),
  false,
  '3. service_role cannot execute unscoped reconcile_notification_delivery_unknown'
);

-- 4. Scoped RPCs remain executable by service_role
SELECT is(
  has_function_privilege('service_role', 'public.reserve_notification_delivery(text,uuid,uuid,text,text,date,integer,integer)'::regprocedure, 'EXECUTE')
  AND has_function_privilege('service_role', 'public.finalize_notification_retry_failure_scoped(uuid,uuid,uuid,text,timestamptz,text,integer,text,text,text)'::regprocedure, 'EXECUTE')
  AND has_function_privilege('service_role', 'public.reconcile_notification_delivery_unknown_scoped(uuid,uuid,text,text)'::regprocedure, 'EXECUTE'),
  true,
  '4. Scoped 014 RPCs are executable by service_role'
);

-- 5. A3: Seed reservation for Company A
CREATE TEMP TABLE _tr_r1 AS
SELECT * FROM public.reserve_notification_delivery(
  'tr:collision:key:1',
  'c1414141-0000-4000-8000-000000000001',
  'e1414141-0000-4000-8000-000000000051',
  'msme_deadline_alert_5d',
  '5-day',
  '2027-03-23',
  5,
  120
);

SELECT throws_ok(
  $$
    SELECT * FROM public.reserve_notification_delivery(
      'tr:collision:key:1',
      'c1414141-0000-4000-8000-000000000002',
      'e1414141-0000-4000-8000-000000000052',
      'msme_deadline_alert_5d',
      '5-day',
      '2027-03-23',
      5,
      120
    )
  $$,
  '42501', NULL,
  '5. Cross-tenant idempotency-key collision raises 42501 and discloses nothing'
);

-- 6. A3: Same company, wrong invoice collision also raises 42501
SELECT throws_ok(
  $$
    SELECT * FROM public.reserve_notification_delivery(
      'tr:collision:key:1',
      'c1414141-0000-4000-8000-000000000001',
      'e1414141-0000-4000-8000-000000000052',
      'msme_deadline_alert_5d',
      '5-day',
      '2027-03-23',
      5,
      120
    )
  $$,
  '42501', NULL,
  '6. Cross-invoice idempotency-key collision raises 42501'
);

-- 7. A4: finalize_notification_retry_failure_scoped preserves provider_message_id on delivery_unknown
SELECT is(
  public.finalize_notification_retry_failure_scoped(
    (SELECT id FROM _tr_r1),
    'c1414141-0000-4000-8000-000000000001',
    (SELECT worker_claim_token FROM _tr_r1),
    'delivery_unknown',
    NULL,
    'db_finalize_failed',
    201,
    'POST_201_DB_FINALIZE_FAILED',
    NULL,
    'brevo-preserved-msg-123'
  ),
  'updated',
  '7. Scoped failure finalization accepts provider_message_id'
);

SELECT is(
  (SELECT provider_message_id FROM public.notification_retry_queue WHERE id = (SELECT id FROM _tr_r1)),
  'brevo-preserved-msg-123',
  '8. provider_message_id is durably preserved on delivery_unknown row'
);

-- 9. J: Cross-company reconcile_notification_delivery_unknown_scoped returns not_found
SELECT is(
  public.reconcile_notification_delivery_unknown_scoped(
    (SELECT id FROM _tr_r1),
    'c1414141-0000-4000-8000-000000000002',
    'delivered',
    'Wrong company attempt'
  ),
  'not_found',
  '9. Cross-company scoped reconciliation is rejected'
);

-- 10. J: Matching company scoped reconciliation succeeds
SELECT is(
  public.reconcile_notification_delivery_unknown_scoped(
    (SELECT id FROM _tr_r1),
    'c1414141-0000-4000-8000-000000000001',
    'delivered',
    'Confirmed in Brevo delivery dashboard'
  ),
  'reconciled',
  '10. Matching-company scoped reconciliation succeeds'
);

SELECT * FROM finish();
ROLLBACK;
