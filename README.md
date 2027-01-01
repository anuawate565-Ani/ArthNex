# ArthNex — Limited Cash. Multiple Invoices. Explainable Payment Decisions.

**Evidence-backed MSMED Act Section 15/16 compliance, Section 37(2)(g)/43B(h) cash-constrained payment prioritization (0/1 Knapsack), durable three-way Invoice–PO–GRN matching, and audit-ready reporting for Indian B2B finance teams.**

> **Synthetic Data & Legal Disclaimer:** All pre-loaded demo records (`Sahyadri Auto Components Pvt. Ltd.`) are **synthetic test data**. Section 16 compound-interest figures, Form MSME-1 CSV exports (`DRAFT PREPARATION EXPORT — NOT AN OFFICIAL MCA FORM MSME-1 FILING`), and Form 3CD Clause 22 notes (`INTERNAL AUDIT WORKING NOTE — NOT AN OFFICIAL FORM 3CD FILING`) are decision-support estimates — **not** guaranteed savings, legal advice, or official statutory filings. Qualified CA/legal review is required before filing.
>
> **Status Notice:** Local engineering verification (`001`–`022`, `18` pgTAP suites, `275` unique assertions, `223` unique Node tests across `58` suites, clean-room portable release archive, upgraded local persistent DB `001`–`022` with verified backup, and real Chrome `159` visual acceptance) completed. **GitHub push, live GitHub Actions run, hosted Supabase/Vercel deployment, and live Groq/Brevo provider runs remain pending owner authorization.** See [RELEASE_READINESS.md](RELEASE_READINESS.md).

---

## Product Screenshots (Synthetic Judge Demo Data)

| Dashboard (Desktop `1440×900`) | Decision Desk — Durable 3-Way Match (`Migration 022`) |
| --- | --- |
| ![ArthNex Dashboard](assets/screenshots/dashboard-desktop.png) | ![Decision Desk 3-Way Match](assets/screenshots/decision-desk-3way-match.png) |

| Tax Optimizer (₹18.5L Budget Scenario) | AI Financial Copilot (`Demo Simulation` Mode) |
| --- | --- |
| ![Tax Optimizer Budget](assets/screenshots/tax-optimizer-budget.png) | ![AI Financial Copilot](assets/screenshots/ai-copilot-grounded.png) |

| Partial Payment (`₹2,00,000` Confirmed) | Payment Reversal (`₹12,00,000` Restored) |
| --- | --- |
| ![Partial Payment Ledger](assets/screenshots/invoice-audit-payment-ledger.png) | ![Payment Reversal Ledger](assets/screenshots/invoice-audit-payment-reversed.png) |

| Audit History (`workspace_audit` Search) | Mobile Responsive (`390×844`) |
| --- | --- |
| ![Workspace Audit History](assets/screenshots/workspace-audit-history.png) | ![Mobile Dashboard](assets/screenshots/dashboard-mobile.png) |

---

## 1. Problem Statement

Under **Section 15** of India's **MSMED Act, 2006**, buyers must pay Micro and Small suppliers within **15 days** (without a written agreement) or the agreed period **capped at 45 calendar days** from acceptance/deemed acceptance (`Sec. 2(b)`). Under **Section 43B(h)** of the Income-tax Act, 1961 (through FY 2025–26) and **Section 37(2)(g) & Section 37(3)** of the Income-tax Act, 2025 (FY 2026–27 onward), unpaid Micro and Small supplier balances past the Section 15 limit at year-end are **disallowed as a tax deduction in that year and deferred to the year of actual payment**. Late payments also incur **Section 16** compound interest with monthly rests at **3× the RBI Bank Rate**, permanently non-deductible under **Section 23**.

Standard ERPs calculate due dates from `Invoice Date + Entered Credit Days` (missing the 45-day cap and Sec. 2(b) 15-day defect-objection clock resets), mix exempt suppliers (Medium/Traders/unregistered) with covered MSEs, and offer no constrained optimization when year-end cash (`₹13,00,000`) is smaller than total payables (`₹37,50,000`).

---

## 2. Implemented Capabilities

| Capability | Status | Notes |
| --- | --- | --- |
| Statutory Sec. 2(b)/15 triggers & 0/1 Knapsack Tax Optimizer | **Implemented** | Exact branch-and-bound (`N <= 25`, verified `maxGap = ₹0` vs brute-force for `N=8/12/16`) + scaled DP approximate fallback (`N > 25`); historical `asOfDate` prioritization (`ARB-H1`) |
| Isolated Per-Visitor Judge Demo (RLS) | **Implemented** | Anonymous Supabase Auth (`is_anonymous = true`), no shared password, `seed_judge_sandbox()` / `reset_judge_sandbox()`, `DEMO-100` fixture, zero paid AI/email calls |
| Authenticated Registered-User Onboarding | **Implemented** | Email confirmation, fail-closed `provision_user_workspace()` (`016`/`017`/`019`), empty private workspace (`₹0` initial budget, zero sample rows) |
| AI Document Intake + Evidence Provenance | **Implemented** | Groq REST API (configurable via `GROQ_MODEL`, default `openai/gpt-oss-20b`) + deterministic `ruleParser.ts` fallback; normalized INR & line-item evidence spans (`fieldEvidence.ts`), `validateEvidencePayload()` |
| Purchase Orders, GRN & Durable 3-Way Match | **Implemented** | Migrations `020`–`022`: `three_way_match_allocations`, `FOR UPDATE` row locking on `goods_receipts`, `invoices`, & `invoice_line_items`, authoritative invoice-line & PO-line validation, atomic first-PO binding, blank/ambiguous SKU rejection, `request_id` idempotency, wired directly in Decision Desk UI |
| Decision Desk & Cash-Flow Forecasting | **Implemented** | Opening cash input, forward obligation inclusion (`FIN-002`), 30/60/90-day horizons, scenario comparison, `Trace this number`, JSON & formula-safe CSV Reconciliation Pack |
| Historically Accurate As-Of Reports | **Implemented** | Unified `resolveHistoricalInvoiceStatus()` across `invoice_register`, `audit_invoice_register`, `outstanding_payables`, Form MSME-1, Form 3CD working notes, Dashboard, and Financial Copilot; future payments excluded from default interest projections unless explicitly enabled |
| Smart Exception Center | **Implemented** | `transition_exception()` (`019`) with optimistic concurrency (`40001`), mandatory reasons, inner RPC revoked from `authenticated` |
| Audit Trail (Full-History Search & Cursor Pagination) | **Implemented** | Trigger-captured `workspace_audit` across consequential tables, server-side search + stable cursor pagination (`recorded_at`, `id`), `idx_workspace_audit_filter_cursor` |
| AI Financial Copilot | **Beta (Deterministic Verified)** | Grounded facts router + attribution/contradiction validator; live Groq narrative evaluation `NOT RUN` |
| Brevo Alerts & Durable Retry Queue | **Beta (Local/Mock Verified)** | Claim tokens (`004`), retry queue (`010`), lifecycle guards (`013`/`014`), `authorized_alert_recipient` (`019`); live Brevo not tested |
| Distributed Rate Limiting | **Implemented** | Migration `012` PostgreSQL RPC; fails closed (HTTP `503`) if `RATE_LIMIT_HASH_SECRET` is unset in production |
| Govt Udyam/GST/MCA API & Image OCR | **Not Implemented** | Manual verification checkbox; zero-text scanned PDFs return `422 OCR_REQUIRED` |

---

## 3. Architecture

```mermaid
flowchart LR
  UI["Next.js 15 App Router UI (ArthNex)"] -->|"PDF/TXT Text"| Extract["/api/extract-invoice (Groq + ruleParser fallback)"]
  UI -->|"Natural Language Query"| Assistant["/api/assistant (Deterministic + Grounded Groq)"]
  UI -->|"0/1 Knapsack + Sec. 16"| Engine["src/lib/arbitrage.ts + decisionSupport.ts"]
  UI -->|"Auth + RLS"| Supa[("Supabase PostgreSQL 17 + Migrations 001–022")]
  UI -->|"Bell / Cron"| Alerts["/api/send-alerts (Claim Token + Retry Enqueue)"]
  Cron["Cron Scheduler"] -->|"CRON_SECRET"| Retries["/api/process-alert-retries (SKIP LOCKED)"]
  Alerts -->|"HTTP 201"| Brevo["Brevo Transactional Email"]
  Retries -->|"Bounded Backoff / delivery_unknown"| Brevo
  Supa -->|"Sec. 2(b)/15, 3-Way Match, Audit"| Triggers["PL/pgSQL Triggers + Protected RPCs"]
```

---

## 4. Setup & Environment Variables

Requirements: **Node.js 22+ / 24+** (CI targets Node `24`; verified locally on Node `26.15.0`), **npm**, and **Supabase / PostgreSQL 17** for database features.

```bash
npm ci
cp .env.example .env.local   # fill in your own local/sandbox values
npm run dev
```

Documented environment variable **names** (never commit values):
- `NEXT_PUBLIC_SUPABASE_URL` — Supabase API URL (`http://127.0.0.1:54321` locally)
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — Supabase anon/publishable key
- `SUPABASE_SERVICE_ROLE_KEY` — Server-only key for API routes
- `GROQ_API_KEY` — Optional server-only Groq API key (falls back to deterministic TypeScript logic when unset)
- `GROQ_MODEL` — Optional server-only model override (defaults to `openai/gpt-oss-20b`)
- `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `ALERT_RECIPIENT_EMAIL` — Server-only Brevo alert configuration
- `CRON_SECRET` — Required secret for `/api/send-alerts` (`GET`) and `/api/process-alert-retries`
- `RATE_LIMIT_HASH_SECRET` — Required in production (`>= 16` chars); fails closed (`503`) if unset
- `TRUSTED_PROXY_HEADER` — Optional proxy header name (e.g., `x-real-ip`)

---

## 5. Database Migrations (`001`–`022`)

Apply **strictly in numeric order** (exclude `*_rollback.sql` scripts) to a fresh or backed-up database:

- `001_initial_schema.sql` — core tables, RBI rates, Sec. 2(b)/15 triggers
- `002_rls_security.sql` — tenant-scoped RLS & sandbox RPCs
- `003_p0_security_hardening.sql` — fail-closed company INSERT & immutable flags
- `004_p0_alert_claim_tokens.sql` — atomic UUID claim tokens for alerts
- `005_product_expansion.sql` — POs, line items, payments, evidence, discrepancies
- `006_adversarial_hardening.sql` — atomic RPCs & payment ledger guards
- `007_financial_integrity_duplicate_po_guards.sql` — duplicate/cross-vendor PO guards
- `008_discrepancy_resolution_audit_guards.sql` — discrepancy delete block & atomic RPC
- `009_discrepancy_status_write_guard.sql` — blocks direct status UPDATE & forged audit
- `010_notification_retry_queue.sql` — server-only Brevo retry queue (`SKIP LOCKED`)
- `011_invoice_gst_component_persistence.sql` — CGST/SGST/IGST/other_charges/round_off columns
- `012_distributed_rate_limit.sql` — PostgreSQL distributed rate limiting RPC
- `013_notification_lifecycle_and_security_guards.sql` — notification reservation lifecycle guards
- `014_targeted_remediation_guards.sql` — scoped retry failure & reconciliation guards
- `015_seed_judge_sandbox_gst_components.sql` — synthetic GST seed data for demo sandbox
- `016_user_workspace_provisioning.sql` — `provision_user_workspace()` RPC
- `017_verified_email_enforcement.sql` — confirmed-email check in workspace provisioning
- `018_gst_nonneg_and_sandbox_temp_qual.sql` — non-negative GST checks & `pg_temp._po_map`
- `019_decision_support.sql` — `cash_inputs`, `goods_receipts`, `workspace_audit`, `workspace_permitted`, `DEMO-100`
- `020_post_forensic_remediation.sql` — `three_way_match_allocations` & audit cursor index
- `021_three_way_match_hardening.sql` — SKU/unit/price/tax/PO/cancelled-PO/line-qty enforcement & `request_id` idempotency
- `022_three_way_match_invoice_integrity.sql` — authoritative `invoice_line_id` validation, price/tax forgery rejection, header-only & blank-SKU rejection, and atomic unlinked-invoice PO binding

See [RELEASE_MANIFEST.md](RELEASE_MANIFEST.md) for paired `*_rollback.sql` scripts.

- Forward migrations (`019`–`022`) are **once-only** unless explicitly rolled back first; rollback scripts refuse execution when durable history exists.
- After applying migrations via `psql`, run `NOTIFY pgrst, 'reload schema';` (or restart PostgREST) so new RPCs and tables are exposed immediately.
- Never run `supabase db reset` against persistent environments with user data.

---

## 6. Guided Judge Demo Instructions (No Signup Required)

1. Open `/login` and click **Launch Isolated Demo** (creates an isolated anonymous Supabase Auth session with `is_anonymous = true` and seeds synthetic `Sahyadri Auto Components Pvt. Ltd.` records). No shared password is required, and demo sessions never call live Groq or Brevo APIs.
2. **Dashboard:** Inspect `₹36,00,000` active outstanding (`₹1,50,000` paid, `₹0` overdue at demo anchor `2027-03-23`) and `₹3,02,016` protected tax shield at the default `₹13,00,000` budget.
3. **Purchase Orders & Durable 3-Way Match (`Tax Optimizer → Decision Desk`):** Record `10` accepted units on `PO-2027-0101`, commit a `6`-unit `Partially Matched` allocation against `APX-2027-0118` (`DIE-8840`), verify over-allocation (`+5 > 4 remaining`) is rejected, and reload the browser to confirm the `v1 · decision-v3` row persists in PostgreSQL.
4. **Partial Payment & Reversal (`Invoices → APX-2027-0118 → Payments`):** Record a partial payment (e.g. `₹2,00,000`), verify remaining drops to `₹10,00,000`, then click **Reverse** to restore `₹12,00,000` while preserving the `Reversed` history row.
5. **Budget Optimization:** Increase `Available Cash Before 31 Mar 2027` from `₹13,00,000` to `₹18,50,000` and inspect updated `Pay Now` / `Unfunded Risk` recommendations.
6. **Grounded Copilot & Exports:** Click **AI Financial Copilot** (`[data-testid="nav-ai-copilot"]`), ask `"What is my total active outstanding balance?"` (returns exact `₹36,00,000` tagged `Demo Simulation` with statutory citation), search `workspace_audit` for `three_way_match_allocations`, and download the formula-safe Reconciliation Pack CSV.
7. Click **Reset Demo Data** anytime to reset only your own sandbox workspace.

---

## 7. Engineering Verification & Reproducible Benchmarks

```bash
npm run format:check                 # Prettier check (PASS, exit 0)
npm run typecheck                    # tsc --noEmit (PASS, exit 0)
npm run lint                         # ESLint (PASS, exit 0, 0 warnings)
npm test                             # 223/223 unique tests, 58 suites (PASS, exit 0)
node scripts/check-release-files.mjs # Manifest + CI check (22/22 migrations, 18/18 pgTAP suites)
node scripts/check-tap.mjs           # Strict TAP validator used in GitHub Actions CI
npm run build                        # Production Next.js build (13/13 routes)
```

Measured engineering evidence (2026-12-31, unique counts — repeated rollback runs are reported separately, not double-counted):
- **PostgreSQL 17.12 (fresh `001`–`022`):** **`18/18` pgTAP suites (`275/275` unique assertions)** passed pure TAP (`malformedLines=0`) via `scripts/check-tap.mjs`. Post-rollback (`022` → `009` → `022`) regression passed **`14/14` suites (`159/159` assertions)**. Upgrade test from populated `001`–`006` → `022` matched exactly (`6|3761800.00`).
- **2-connection concurrency (`5/5` PASS):** payment overpayment (`6000.00` committed), GRN qty ceiling (`40.0000`), invoice-line qty ceiling (`30.0000`), conflicting unlinked-invoice PO binding (`1` row), and concurrent `request_id` replay (identical UUID, `1` row).
- **Persistent local DB (`supabase_db_arthnex-supabase-test`):** Backed up (`.sql` + `.dump`, verified `pg_restore`), `004`–`006` reconciled after verifying all objects, `007`–`022` applied cleanly (`22` migrations, `18` public tables, `22` invoices = `₹1,60,00,320.00` preserved untouched), PostgREST schema cache reloaded.
- **0/1 Knapsack optimizer benchmark (synthetic seeded instances, `solveZeroOneKnapsack`):**
  - Exact branch-and-bound vs brute-force: `n=8` gap `₹0.00` (`₹4,70,113.07`), `n=12` gap `₹0.00` (`₹5,89,686.24`, `0.30ms`), `n=16` gap `₹0.01` (`₹9,79,991.59` vs `₹9,79,991.60` epsilon tie-break tolerance, `2.02ms`).
  - Scaled DP fallback (`n > 25`, deterministic heuristic — not guaranteed globally optimal): `n=30` feasible & repeatable (`9.17ms`), `n=50` feasible & repeatable (`2.77ms`), `n=100` feasible & repeatable (`2.80ms`).
- **AI fact-validation & historical accuracy:** `resolveHistoricalInvoiceStatus()` prevents contradictory status/balance outputs across exports, Dashboard, and Copilot; future payments are excluded from default interest projections unless explicitly enabled; **live Groq/Gemini inference: `NOT RUN`**.
- **Dependency & secret scans:** `npm audit --audit-level=high` exits `0` (`0` critical, `0` high, `2` moderate dev-only advisories under `@typescript-eslint`); supplementary regex secret scan found `0` secrets (`gitleaks` runs SHA-pinned in GitHub Actions; not installed locally).

---

## 8. Limitations, Disclaimers & License

- **No government API / OCR integration:** Udyam/GST/MCA verification requires manual portal confirmation; scanned image PDFs require external OCR.
- **Original document storage:** Only extracted excerpts and SHA-256 fingerprints are retained locally; a hash does not prove the original file is stored.
- **External providers:** Live Groq, Gemini, Brevo, and hosted Supabase remain separately authorized and unverified in this run.
- **Cron SLA:** `vercel.json` schedules daily cron jobs only (sub-daily retries require Vercel Pro or an external scheduler).
- **License & Attribution:** [MIT License](LICENSE) — original baseline (`3f51bba`..`3a113cd`) **Copyright (c) 2026 Sahil Gunjite** (preserved per MIT License requirements). Subsequent security remediation, migrations `003`–`022`, Decision Desk, durable three-way matching, verification suites, and public release packaging maintained by **Aniruddha Raghunath Awate** (`anuawate565-Ani`).
- **Target Public Repository:** `https://github.com/anuawate565-Ani/ArthaNex` *(publication pending owner push)*
