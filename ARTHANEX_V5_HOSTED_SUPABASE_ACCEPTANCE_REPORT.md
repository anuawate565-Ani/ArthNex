# ArthaNex V5.0 — Hosted Supabase Migration & Acceptance Report

**Date:** 2027-01-01 (IST)  
**Target:** Hosted Supabase Mumbai (`ap-south-1`, Free tier, Supavisor session pooler `:5432`, PostgreSQL `17.12`)  
**Repository:** `https://github.com/anuawate565-Ani/ArthNex` (branch `main`, pre-V5 baseline commit `dae07d8d9f864fa2f8728a844d0600bdcbde6ef8`)  
**Local Isolation:** `.env.local` local Supabase URL and credentials were left untouched (`127.0.0.1:54321`). Zero secrets or connection strings are printed or stored in this report.

---

## Executive Verdict

**`READY FOR VERCEL DEPLOYMENT`** (with owner-action Supabase Auth dashboard toggles and Vercel environment variable setup listed below prior to live traffic).

---

## 1. Critical Defect Found & Fixed During Hosted Acceptance

| Finding                                | Root Cause                                                                                                                                                                                                                | Impact Without Fix                                                                                                                           | Fix Applied                                                                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`service_role` missing table grants** | Hosted Supabase project was created with **Automatic API access grants disabled**. Local Docker Supabase masks this because local defaults grant `ALL` on `public` tables to `service_role`. Tables created in `001`/`005` had `has_table_privilege('service_role', ..., 'SELECT') = false`. | Every server-side API route (`/api/assistant`, `/api/extract-invoice`, `/api/send-alerts`, `/api/process-alert-retries`) would fail with PostgreSQL permission denied on Vercel production. | Added forward migration **`supabase/migrations/024_service_role_explicit_grants.sql`** (+ rollback + `supabase/tests/service_role_grants_test.sql`). Least-privilege grants **only** to `service_role` — zero changes to `PUBLIC`, `anon`, `authenticated`, or RLS. |

Historical migrations `001`–`023` were **not** modified.

---

## 2. Hosted Migration Inventory (`001`–`024`)

All 24 forward migrations are applied and recorded in `supabase_migrations.schema_migrations` on the hosted Mumbai (`ap-south-1`) PostgreSQL `17.12` instance, with PostgREST schema reload notified (`NOTIFY pgrst, 'reload schema'`).

- **`001`–`023`**: Applied cleanly in sequence on an empty hosted `public` schema.
- **`024_service_role_explicit_grants.sql`**: Tested locally first (apply -> pgTAP `6/6` -> rollback -> re-apply), then applied idempotently to hosted Mumbai Supabase (`001`–`023` skipped cleanly, `024` applied in `127 ms`).
- **Rollback scripts**: Present for `006`–`024` (note: destructive rollbacks were **not** executed against the hosted database; rollback/re-apply is verified in disposable local/CI PostgreSQL).

---

## 3. Hosted Schema, RLS & Least-Privilege Grant Audit

| Metric / Check                                  | Result      |
| ----------------------------------------------- | ----------- |
| Public tables                                   | `21`        |
| Tables with RLS enabled (`rowsecurity = true`)  | `21 / 21`   |
| Tables missing RLS                              | `0`         |
| Public RLS policies                             | `67`        |
| `SECURITY DEFINER` functions missing `search_path` | `0`      |
| Foreign keys / Triggers / Indexes               | `31 / 31 / 65` |
| Non-trigger RPCs executable by `anon`           | `0`         |
| `service_role` reads on all 15 API-touched tables | `15 / 15 PASS` |
| `service_role` `UPDATE` on `public.invoices`    | `PASS`      |
| `anon` / `authenticated` blocked from internal tables (`ai_usage_budgets`, `ai_active_leases`, `ai_provider_health`, `api_rate_limits`, `notification_retry_queue`) | `PASS` |

---

## 4. Hosted Seeded State & Functional Smoke Verification

All functional mutation tests ran inside **rolled-back transactions** on the hosted database; the durable concurrency race used uniquely timestamped keys that were explicitly deleted immediately after assertions.

### Synthetic Demo Workspace Baseline (Zero Residue Verified)

| Table                    | Count |
| ------------------------ | ----- |
| `companies`              | `1`   |
| `vendors`                | `5`   |
| `invoices`               | `5`   |
| `purchase_orders`        | `3`   |
| `po_line_items`          | `3`   |
| `invoice_line_items`     | `3`   |
| `invoice_payments`       | `1`   |
| `invoice_discrepancies`  | `1`   |
| `defect_objections`      | `1`   |
| `rbi_bank_rates`         | `7`   |
| `auth.users`             | `0`   |
| `ai_usage_budgets`       | `0`   |
| `ai_active_leases`       | `0`   |

### Live Hosted Checks Executed (2027-01-01)

| Check                                                                 | Result | Evidence                                                                 |
| --------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------ |
| `service_role` table access across 15 API tables                      | `PASS` | All 15 `SELECT count(*)` succeeded under `SET LOCAL ROLE service_role`   |
| `seed_judge_sandbox()` deterministic clone (Judge A)                  | `PASS` | `5` invoices seeded inside isolated sandbox (`is_sandbox = true`)        |
| Sec. 15 45-day cap (`KAV-2027-0402`, 90d written credit)              | `PASS` | `delivery_date = 2027-02-13` -> `final_statutory_payment_deadline = 2027-03-30` (verified via SQL `::text`) |
| Partial payment trigger (`APX-2027-0118`)                             | `PASS` | Recording `250000` updated `invoices.paid_amount = 250000`               |
| Payment reversal trigger                                              | `PASS` | Reversing updated `invoices.paid_amount = 0`                             |
| `reset_judge_sandbox()`                                               | `PASS` | Restored `>= 5` seeded invoices inside Judge A sandbox                   |
| Judge A vs Judge B tenant isolation                                   | `PASS` | Distinct sandboxes; cross-read `companies=0`, `invoices=0`, cross-update `rowCount=0` |
| `anon` isolation vs public demo read                                  | `PASS` | `anon` sees `0` Judge A invoices, `5` public demo invoices (`...0001`)   |
| 4-connection hosted durable AI budget concurrency (`consume_ai_usage_budget`) | `PASS` | `globalLimit=2`: **`2 allowed / 2 denied`** (`denied_scope: ["global_concurrency"]`), exact serialization verified, leases released & test rows deleted |

*(Historical baselines kept strictly separate: `275/275` prior pgTAP assertions before `023`/`024`, `5/5` prior local concurrency tests, and Brevo live synthetic email `delivered` earlier on 2027-01-01 at `13:33:06+05:30`.)*

---

## 5. Compatibility Checks for Vercel Production

- **Vercel Cron (`vercel.json`)**: `/api/send-alerts` (`0 9 * * *`) and `/api/process-alert-retries` (`0 10 * * *`) — both daily, compatible with Vercel Hobby/Free plan.
- **Recommended Vercel Region**: **`bom1` (Mumbai)** to colocate with Supabase `ap-south-1`.
- **Content Security Policy (`next.config.ts`)**: `connect-src 'self' https://*.supabase.co wss://*.supabase.co` allows hosted Supabase REST/Auth/Realtime without wildcarding.
- **Hosted HTTP/Auth/Browser E2E**: **Not yet run** against the hosted HTTPS endpoint because hosted API keys (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`) are intentionally absent from `.env.local` (which remains pointed to local Docker `127.0.0.1:54321`).

---

## 6. Owner Action Required — Hosted Supabase Auth Dashboard

Before opening the Vercel deployment to judges:

1. **Authentication -> Sign In / Providers -> Anonymous Sign-Ins**: Toggle **ON** (required for isolated per-visitor Judge Demo sandboxes).
2. **Authentication -> URL Configuration**:
   - Set **Site URL** to your final Vercel production URL (e.g. `https://<project>.vercel.app`).
   - Add **Redirect URLs**:
     - `https://<project>.vercel.app/login`
     - `https://<project>.vercel.app/reset-password`
3. **Authentication -> Attack Protection (optional, recommended)**: If enabling Cloudflare Turnstile / CAPTCHA, ensure client widget integration matches before turning it on, otherwise anonymous sign-ins will be rejected.
4. **Database -> Settings -> Data API**: Leave Automatic API grants **disabled** — migration `024` provides the explicit least-privilege grants for `service_role`.

---

## 7. Vercel Environment Variable Checklist

Set these in **Vercel Project -> Settings -> Environment Variables** (never commit values; **do NOT upload `HOSTED_DATABASE_URL`** to Vercel).

| Variable                       | Required | Scope       | Where to Obtain / Value Notes                                                                 |
| ------------------------------ | -------- | ----------- | --------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`     | Yes      | Browser     | Hosted Mumbai Supabase Project Settings -> API -> Project URL (`https://<ref>.supabase.co`)   |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes     | Browser     | Hosted Mumbai Supabase Project Settings -> API -> `anon` public key                           |
| `SUPABASE_SERVICE_ROLE_KEY`    | Yes      | Server-only | Hosted Mumbai Supabase Project Settings -> API -> `service_role` key                          |
| `RATE_LIMIT_HASH_SECRET`       | Yes      | Server-only | Random HMAC secret (`>= 16` chars); rate limiter fails closed (HTTP `503`) if unset           |
| `CRON_SECRET`                  | Yes      | Server-only | **Generate fresh random secret** (not currently present in `.env.local`) for Vercel Cron auth |
| `GROQ_API_KEY`                 | Yes      | Server-only | Primary Groq key (used by `/api/extract-invoice` live extraction for registered users)        |
| `GROQ_API_KEY_1`               | Yes      | Server-only | Hybrid AI Copilot slot `groq-1`                                                               |
| `GROQ_API_KEY_2`               | Optional | Server-only | Hybrid AI Copilot slot `groq-2` (failover)                                                    |
| `GEMINI_API_KEY_1`             | Yes      | Server-only | Hybrid AI Copilot slot `gemini-1`                                                             |
| `GEMINI_API_KEY_2`             | Optional | Server-only | Hybrid AI Copilot slot `gemini-2` (failover)                                                  |
| `GROQ_MODEL`                   | Optional | Server-only | Default: `openai/gpt-oss-20b`                                                                 |
| `GEMINI_MODEL`                 | Optional | Server-only | Default: `gemini-3.1-flash-lite`                                                              |
| `AI_PROVIDER_ORDER`            | Optional | Server-only | `groq-1,gemini-1,groq-2,gemini-2`                                                             |
| `AI_LIVE_DEMO_ENABLED`         | Optional | Server-only | Start with `false` for initial smoke test; set `true` once Auth & hosted budgets are verified |
| `BREVO_API_KEY`                | Yes*     | Server-only | Required for live statutory email alerts (`/api/send-alerts`, `/api/process-alert-retries`)   |
| `BREVO_SENDER_EMAIL`           | Yes*     | Server-only | Verified Brevo sender address                                                                 |
| `ALERT_RECIPIENT_EMAIL`        | Yes*     | Server-only | Authorized alert recipient address                                                            |
| `TRUSTED_PROXY_HEADER`         | Optional | Server-only | `x-real-ip` (Vercel default)                                                                  |

*(Do **not** set `HOSTED_DATABASE_URL` or any shared demo password in Vercel.)*

---

## 8. Release Gate Summary

| #  | Release Gate                                       | Status    | Notes                                                                    |
| -- | -------------------------------------------------- | --------- | ------------------------------------------------------------------------ |
| 1  | Hosted DB connectivity (`ap-south-1`, PG `17.12`)  | `PASS`    | Supavisor session pooler `:5432` SSL connected                           |
| 2  | Forward migrations `001`–`024` applied & tracked   | `PASS`    | `24/24` tracked in `supabase_migrations.schema_migrations`               |
| 3  | RLS enabled on all `21` public tables              | `PASS`    | `67` policies; `0` `SECURITY DEFINER` missing `search_path`              |
| 4  | Least-privilege API & `service_role` grants (`024`)| `PASS`    | `15/15` API-touched tables verified; `anon` blocked from internal tables |
| 5  | Judge Sandbox isolation & financial triggers       | `PASS`    | Rolled-back tests verified A/B isolation, 45d cap, payment & reversal    |
| 6  | Hosted durable AI budget concurrency race          | `PASS`    | `4` real concurrent connections -> `2 allowed / 2 denied`                |
| 7  | Zero synthetic test residue in hosted DB           | `PASS`    | `1` company, `5` invoices, `0` `auth.users`, `0` budgets, `0` leases     |
| 8  | Local regression suite (`format`, `typecheck`, `lint`, `test`, `build`, `manifest`) | `PASS` | Executed after `024` creation (see commit verification) |
| 9  | Secret scan (repo & report, zero leaked credentials) | `PASS`  | Zero secrets committed; `.env.local` git-ignored                         |
| 10 | Hosted Auth dashboard toggles (Anonymous / URLs)   | `BLOCKED` | Owner dashboard action required before public Judge Demo launch          |
| 11 | Hosted HTTP / PostgREST / Vercel E2E smoke test    | `NOT RUN` | Awaits owner adding hosted API keys to Vercel & deploying                |
