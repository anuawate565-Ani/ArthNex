-- Rollback for 010_notification_retry_queue.sql
-- Drops notification retry queue functions and table cleanly.

BEGIN;

DROP FUNCTION IF EXISTS public.get_notification_queue_metrics(uuid);
DROP FUNCTION IF EXISTS public.reconcile_notification_delivery_unknown(uuid, text, text);
DROP FUNCTION IF EXISTS public.finalize_notification_retry_failure(uuid, uuid, text, timestamptz, text, integer, text);
DROP FUNCTION IF EXISTS public.finalize_notification_retry_delivered(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.claim_notification_retry_batch(integer, integer);
DROP FUNCTION IF EXISTS public.enqueue_notification_retry(text, uuid, uuid, text, text, date, text, timestamptz, text, integer, text, integer);
DROP TABLE IF EXISTS public.notification_retry_queue;

COMMIT;
