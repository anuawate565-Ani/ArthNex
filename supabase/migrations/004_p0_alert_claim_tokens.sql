-- P0 Finding 2 Security Hardening: Email alert claim ownership tokens
-- Additive, idempotent migration. Leaves 001, 002, and 003 intact.
--
-- Rollback SQL (run ONLY after draining all new-code workers):
--   BEGIN;
--   ALTER TABLE public.invoices
--     DROP COLUMN IF EXISTS alert_15d_claim_token,
--     DROP COLUMN IF EXISTS alert_5d_claim_token;
--   COMMIT;

BEGIN;

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS alert_15d_claim_token uuid,
  ADD COLUMN IF NOT EXISTS alert_5d_claim_token uuid;

COMMIT;
