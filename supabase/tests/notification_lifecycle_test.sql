-- Final Critical Remediation (C-1, H-1, H-2, M-3, M-4, Low #1-#5, #7) pgTAP Suite
-- Execute ONLY against an isolated disposable DB after migrations 001..013.
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

BEGIN;

SET LOCAL search_path = public, extensions;

SELECT plan(18);

INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, is_anonymous
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  '99999999-9999-4999-9999-00000000000a',
  'authenticated', 'authenticated', 'lc-user@example.test', 'not-used',
  now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.companies (id, owner_id, is_sandbox, name)
VALUES
  ('c9999999-0000-4000-8000-000000000001', '99999999-9999-4999-9999-00000000000a', false, 'LC Prod Co 1'),
  ('c9999999-0000-4000-8000-000000000002', '99999999-9999-4999-9999-00000000000a', false, 'LC Prod Co 2');

INSERT INTO public.vendors (id, company_id, name, enterprise_tier, activity_type)
VALUES ('d9999999-0000-4000-8000-000000000011', 'c9999999-0000-4000-8000-000000000001', 'LC Vendor', 'Micro', 'Manufacturing');

INSERT INTO public.invoices (id, company_id, vendor_id, invoice_number, amount, delivery_date, has_written_agreement, agreed_credit_days)
VALUES
  ('e9999999-0000-4000-8000-000000000051', 'c9999999-0000-4000-8000-000000000001', 'd9999999-0000-4000-8000-000000000011', 'LC-INV-1', 100000, '2027-02-10', true, 45),
  ('e9999999-0000-4000-8000-000000000052', 'c9999999-0000-4000-8000-000000000001', 'd9999999-0000-4000-8000-000000000011', 'LC-INV-2', 200000, '2027-02-10', true, 45),
  ('e9999999-0000-4000-8000-000000000053', 'c9999999-0000-4000-8000-000000000001', 'd9999999-0000-4000-8000-000000000011', 'LC-INV-3', 50000, '2027-02-10', true, 45);

-- 1. reserve_notification_delivery claims a brand new job
CREATE TEMP TABLE _lc_r1 AS
SELECT * FROM public.reserve_notification_delivery(
  'alert:c999:e51:5-day',
  'c9999999-0000-4000-8000-000000000001',
  'e9999999-0000-4000-8000-000000000051',
  'msme_deadline_alert_5d',
  '5-day',
  '2027-03-23',
  2,
  120
);

SELECT is(
  (SELECT (outcome = 'claimed' AND attempt_count = 1 AND worker_claim_token IS NOT NULL) FROM _lc_r1),
  true,
  '1. Initial reserve_notification_delivery claims row atomically'
);

-- 2. Duplicate reserve while processing returns 'processing' with NULL token
SELECT is(
  (SELECT (outcome = 'processing' AND worker_claim_token IS NULL)
   FROM public.reserve_notification_delivery(
     'alert:c999:e51:5-day',
     'c9999999-0000-4000-8000-000000000001',
     'e9999999-0000-4000-8000-000000000051',
     'msme_deadline_alert_5d',
     '5-day',
     '2027-03-23',
     2,
     120
   )),
  true,
  '2. Concurrent reservation while processing is blocked'
);

-- 3. mark_notification_request_started rejects wrong companyId
SELECT is(
  public.mark_notification_request_started(
    (SELECT id FROM _lc_r1),
    'c9999999-0000-4000-8000-000000000002',
    (SELECT worker_claim_token FROM _lc_r1),
    120
  ),
  'lost_ownership',
  '3. mark_notification_request_started enforces company scope'
);

-- 4. mark_notification_request_started succeeds with right company & token
SELECT is(
  public.mark_notification_request_started(
    (SELECT id FROM _lc_r1),
    'c9999999-0000-4000-8000-000000000001',
    (SELECT worker_claim_token FROM _lc_r1),
    120
  ),
  'updated',
  '4. mark_notification_request_started durably stamps external request start'
);

-- 5. Simulate expired lease AT max_attempts after external_request_started_at -> delivery_unknown (NEVER dead_letter or resend!)
UPDATE public.notification_retry_queue
SET attempt_count = max_attempts, lease_expires_at = now() - interval '5 seconds'
WHERE id = (SELECT id FROM _lc_r1);

SELECT is(
  (SELECT count(*)::int FROM public.claim_notification_retry_batch(10, 120)),
  0,
  '5. Expired lease after external request start is never reclaimed'
);

SELECT is(
  (SELECT status FROM public.notification_retry_queue WHERE id = (SELECT id FROM _lc_r1)),
  'delivery_unknown',
  '6. Expired lease after request start transitions to delivery_unknown even at max_attempts'
);

-- 7. Operator retry at max_attempts bumps max_attempts so job can be claimed
SELECT is(
  public.reconcile_notification_delivery_unknown(
    (SELECT id FROM _lc_r1),
    'retry',
    'Verified in Brevo logs that request never arrived'
  ),
  'reconciled',
  '7. Operator reconciliation retry succeeds at max_attempts'
);

CREATE TEMP TABLE _lc_c_reconciled AS
SELECT * FROM public.claim_notification_retry_batch(10, 120);

SELECT is(
  (SELECT (attempt_count = 3 AND max_attempts = 3) FROM _lc_c_reconciled WHERE id = (SELECT id FROM _lc_r1)),
  true,
  '8. Reconciled retry bumped max_attempts and was claimed cleanly'
);

-- 9. mark_notification_provider_accepted + finalize_notification_retry_delivered_scoped
SELECT is(
  public.mark_notification_provider_accepted(
    (SELECT id FROM _lc_c_reconciled),
    'c9999999-0000-4000-8000-000000000001',
    (SELECT worker_claim_token FROM _lc_c_reconciled),
    'brevo-msg-999'
  ),
  'updated',
  '9. mark_notification_provider_accepted records provider message ID'
);

SELECT is(
  public.finalize_notification_retry_delivered_scoped(
    (SELECT id FROM _lc_c_reconciled),
    'c9999999-0000-4000-8000-000000000001',
    (SELECT worker_claim_token FROM _lc_c_reconciled),
    'brevo-msg-999'
  ),
  'updated',
  '10. Scoped delivered finalization succeeds'
);

-- 11. Cancelled job is excluded from dead_letter_count and counted in cancelled_count
CREATE TEMP TABLE _lc_r2 AS
SELECT * FROM public.reserve_notification_delivery(
  'alert:c999:e52:5-day',
  'c9999999-0000-4000-8000-000000000001',
  'e9999999-0000-4000-8000-000000000052',
  'msme_deadline_alert_5d',
  '5-day',
  '2027-03-23',
  5,
  120
);

SELECT is(
  public.finalize_notification_retry_failure_scoped(
    (SELECT id FROM _lc_r2),
    'c9999999-0000-4000-8000-000000000001',
    (SELECT worker_claim_token FROM _lc_r2),
    'cancelled',
    NULL,
    'invoice_already_settled',
    NULL,
    'CANCELLED',
    'Invoice settled before send'
  ),
  'updated',
  '11. Superseded job transitions cleanly to cancelled'
);

SELECT is(
  (SELECT (dead_letter_count = 0 AND cancelled_count = 1 AND delivered_count = 1)
   FROM public.get_notification_queue_metrics('c9999999-0000-4000-8000-000000000001')),
  true,
  '12. Metrics exclude cancelled rows from dead_letter_count'
);

-- 13. list_production_companies_page cursor pagination returns rows without duplicates
CREATE TEMP TABLE _lc_p1 AS
SELECT * FROM public.list_production_companies_page(NULL, NULL, 1);

CREATE TEMP TABLE _lc_p2 AS
SELECT * FROM public.list_production_companies_page(
  (SELECT created_at FROM _lc_p1 LIMIT 1),
  (SELECT id FROM _lc_p1 LIMIT 1),
  1
);

SELECT is(
  (SELECT count(*)::int FROM _lc_p1) = 1
  AND (SELECT count(*)::int FROM _lc_p2) = 1
  AND (SELECT id FROM _lc_p1 LIMIT 1) IS DISTINCT FROM (SELECT id FROM _lc_p2 LIMIT 1),
  true,
  '13. list_production_companies_page paginates deterministically with cursor'
);

-- 14. Direct INSERT of pre-resolved discrepancy blocked for authenticated role
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub', '99999999-9999-4999-9999-00000000000a', true); END $$;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-9999-00000000000a","role":"authenticated","is_anonymous":false}', true); END $$;

SELECT throws_ok(
  $$ INSERT INTO public.invoice_discrepancies (company_id, invoice_id, category, severity, title, explanation, status)
     VALUES ('c9999999-0000-4000-8000-000000000001', 'e9999999-0000-4000-8000-000000000051', 'math_error', 'high', 'Forged', 'Bypass insert', 'resolved') $$,
  '42501', NULL,
  '14. Direct INSERT of pre-resolved discrepancy is blocked'
);

-- 15. Case-normalized forged discrepancy audit event blocked
SELECT throws_ok(
  $$ INSERT INTO public.invoice_audit_events (company_id, invoice_id, event_type, actor_type, summary)
     VALUES ('c9999999-0000-4000-8000-000000000001', 'e9999999-0000-4000-8000-000000000051', '  Discrepancy_Resolved  ', 'user', 'Spoofed case') $$,
  '42501', NULL,
  '15. Case/whitespace-obfuscated discrepancy audit event insert is blocked'
);

RESET ROLE;

-- 16. Low #3: Setting custom GUC arthnex.in_dup_payment_recalc cannot bypass confirmed_duplicate Disputed guard
UPDATE public.invoices
SET duplicate_status = 'confirmed_duplicate'
WHERE id = 'e9999999-0000-4000-8000-000000000053';

DO $$ BEGIN PERFORM set_config('arthnex.in_dup_payment_recalc', 'true', true); END $$;

SELECT throws_ok(
  $$ UPDATE public.invoices SET status = 'Disputed' WHERE id = 'e9999999-0000-4000-8000-000000000053' $$,
  'P0001', NULL,
  '16. Forged arthnex.in_dup_payment_recalc GUC cannot transition confirmed_duplicate to Disputed'
);

-- 17. Low #7: Multiple defect objections keep invoice Disputed anchored to earliest unresolved objection
INSERT INTO public.defect_objections (company_id, invoice_id, objection_date, reason)
VALUES
  ('c9999999-0000-4000-8000-000000000001', 'e9999999-0000-4000-8000-000000000051', '2027-02-12', 'First defect'),
  ('c9999999-0000-4000-8000-000000000001', 'e9999999-0000-4000-8000-000000000051', '2027-02-18', 'Second defect');

UPDATE public.defect_objections
SET resolved_date = '2027-02-20'
WHERE invoice_id = 'e9999999-0000-4000-8000-000000000051'
  AND reason = 'Second defect';

SELECT is(
  (SELECT (status = 'Disputed' AND written_objection_date = '2027-02-12'::date AND objection_resolution_date IS NULL)
   FROM public.invoices
   WHERE id = 'e9999999-0000-4000-8000-000000000051'),
  true,
  '17. Resolving later objection preserves Disputed state anchored to earliest open objection'
);

-- 18. Resolving final open objection returns invoice to Pending
UPDATE public.defect_objections
SET resolved_date = '2027-02-22'
WHERE invoice_id = 'e9999999-0000-4000-8000-000000000051'
  AND reason = 'First defect';

SELECT is(
  (SELECT (status = 'Pending' AND objection_resolution_date = '2027-02-22'::date)
   FROM public.invoices
   WHERE id = 'e9999999-0000-4000-8000-000000000051'),
  true,
  '18. Resolving final open objection transitions invoice back to Pending'
);

SELECT * FROM finish();
ROLLBACK;