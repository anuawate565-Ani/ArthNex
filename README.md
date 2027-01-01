# ArthNex

<p align="center">
  <img src="assets/readme/hero.gif" alt="ArthNex — Know what to pay. Understand why. Synthetic scenario: INR 36 lakh outstanding, INR 13 lakh available." width="100%">
</p>

**Open-source payment decision-support for Indian businesses.** ArthNex helps finance teams decide which supplier invoices to prioritize when cash is limited, using statutory deadlines, mathematical optimization, reconciliation and an evidence-backed AI Copilot.

<p align="center">
  <a href="https://arthnex-bay.vercel.app"><img src="assets/readme/badge-live-demo.svg" alt="Open live demo" width="119" height="34"></a>&nbsp;
  <a href="https://youtu.be/Lr9TPFR8jeo"><img src="assets/readme/badge-walkthrough.svg" alt="Watch the 2 minute 51 second walkthrough" width="167" height="34"></a>&nbsp;
  <a href="https://github.com/anuawate565-Ani/ArthNex/actions/runs/53128201759"><img src="assets/readme/badge-ci-tests.svg" alt="View passing GitHub Actions run" width="142" height="34"></a>&nbsp;
  <a href="LICENSE"><img src="assets/readme/badge-license.svg" alt="Read MIT license" width="123" height="34"></a>
</p>

| Tests | Database migrations | pgTAP suites | CI jobs |
| ---: | ---: | ---: | ---: |
| **323 / 323** | **24 / 24** | **20 / 20** | **4 / 4** |

[Verification evidence](#08-testing-and-verification) · IRYS AI Olympiad — Challenge 02: Build & Contribute · [Public repository](https://github.com/anuawate565-Ani/ArthNex)

**Start in 30 seconds:** [Launch Isolated Demo](https://arthnex-bay.vercel.app/login) → change cash in **Tax Optimizer** → ask the **AI Financial Copilot** which invoice to pay first and why. No account registration required.

> **Demo and legal context:** The sample company and all preloaded records are synthetic. Tax figures are estimates of deduction timing, interest figures are illustrative, and reports are preparation aids. They are not guaranteed savings, legal advice or official filings. Consult a qualified CA/legal professional before applying the results.

**Contents:** [Problem](#01-problem) · [Solution](#02-solution-and-key-results) · [Demo](#03-live-demo) · [Architecture](#04-system-architecture) · [Copilot](#05-hybrid-ai-copilot) · [Features](#06-core-features-and-security) · [Stack](#07-tech-stack) · [Tests](#08-testing-and-verification) · [Setup](#09-setup-and-limitations) · [Credits](#10-credits-and-license)

## 01. Problem

<img src="assets/readme/chapter-01.gif" alt="" width="100%">

A business can know exactly how much it owes and still struggle to decide **which invoices should be paid first**. Consider a synthetic manufacturer with ₹36 lakh in outstanding invoices and ₹13 lakh in available cash.

Finance teams must balance statutory payment deadlines, limited cash, eligibility, purchase-order discrepancies and disputed goods. A simple invoice-date-plus-credit-days calculation can miss important rules.

| Decision challenge | What ArthNex evaluates |
| --- | --- |
| Payment deadline | Acceptance date, written terms and applicable statutory cap |
| Limited cash | Which eligible invoices fit within the budget |
| Reconciliation | Invoice, purchase order and goods receipt discrepancies |
| Financial impact | Estimated deduction timing and applicable interest |

<details>
<summary>Implemented statutory logic and review boundaries</summary>

The existing release models MSMED Act Sections 2(b), 15 and 16: 15 days without a written agreement, or agreed credit capped at 45 calendar days from acceptance/deemed acceptance, including defect-objection handling. Section 43B(h) of the 1961 Income-tax Act (through FY 2025–26) and Section 37(2)(g)/37(3) of the 2025 Act (from FY 2026–27) are modeled for the timing of deductions for eligible unpaid micro and small supplier balances. Section 16 monthly-rest interest is modeled at three times the RBI Bank Rate, with non-deductibility under Section 23.

These are descriptions of the implemented rules in the existing release, not a new legal verification. Eligibility and statutory interpretation require qualified review. Form MSME-1 CSV exports carry the label "DRAFT PREPARATION EXPORT — NOT AN OFFICIAL MCA FORM MSME-1 FILING"; Form 3CD Clause 22 notes are internal audit working notes, not official filings.

</details>

## 02. Solution and key results

<img src="assets/readme/chapter-02.gif" alt="" width="100%">

**Deterministic algorithms calculate. AI explains. Humans approve.**

- **Prioritize payments:** a 0/1 Knapsack optimizer selects eligible whole invoices within a cash budget.
- **Track compliance:** calculate statutory deadlines and highlight risks for review.
- **Reconcile transactions:** match invoice, PO and goods receipt records; flag discrepancies and duplicates.
- **Explain decisions:** a read-only Copilot answers questions using workspace facts and evidence.
- **Maintain control:** isolated workspaces and an auditable payment/reversal ledger.

### Verified synthetic budget scenarios

<img src="assets/readme/pulse.gif" alt="" width="176">

![Three budget scenarios: 7 lakh prioritizes Kaveri with 1,63,592 estimated tax impact; 13 lakh prioritizes Apex with 3,02,016; 18.5 lakh covers both with 4,65,608.](assets/readme/budget-scenarios.svg)

| Available cash | Pay now | Cash left | Estimated tax impact protected |
| ---: | --- | ---: | ---: |
| ₹7,00,000 | Kaveri — ₹6,50,000 | ₹50,000 | **₹1,63,592** |
| ₹13,00,000 | Apex — ₹12,00,000 | ₹1,00,000 | **₹3,02,016** |
| ₹18,50,000 | Both — ₹18,50,000 | ₹0 | **₹4,65,608** |

At ₹18.5 lakh, estimated unfunded tax exposure for the eligible invoices is ₹0 in the simulation. The recommendation changes as the budget changes.

<details>
<summary>Scenario assumptions and full financial results</summary>

Prior live V6.0 audit evidence: `runLiquidityArbitrage()`, Sahyadri Auto Components Pvt. Ltd. (synthetic), as-of 2027-03-23, regime `ITA_2025_37_2_G`, tax slab 25.168%, scenario RBI Bank Rate 6.25% (Section 16 nominal 18.75%, effective 20.4483%). These are scenario inputs and calculations, not an assertion about today's RBI rate.

| Budget | Unfunded invoice | Unfunded tax exposure | Working capital preserved* |
| --- | --- | ---: | ---: |
| ₹7L | APX-2027-0118 | ₹3,02,016 | ₹17,50,000 |
| ₹13L | KAV-2027-0402 | ₹1,63,592 | ₹17,50,000 |
| ₹18.5L | None | ₹0 | ₹17,50,000 |

- Apex Precision Tools: APX-2027-0118, ₹12,00,000, due 2027-03-27.
- Kaveri Industrial Packaging: KAV-2027-0402, ₹6,50,000; 90-day written term capped to 2027-03-30 (45 days from 2027-02-13).
- *Working capital preserved* is the ledger's ₹17.5L of non-urgent payables kept off urgent cash draw in the simulation: BHF-2027-0915 (exempt, ₹7.5L, due 2027-04-01), VEG-2027-0881 (safe to defer, ₹5.2L, due 2027-05-02), SHR-2027-0309 (disputed, ₹4.8L, paused clock). It is not a measured cash saving or leftover budget.
- Partial payment of ₹2L on APX and reversal reconcile balances atomically in PostgreSQL while retaining immutable audit rows.

</details>

### Who it is for

<img src="assets/readme/pulse.gif" alt="" width="176">

Indian SME owners, finance teams and chartered accountants. The proposed commercial approach is CA-led pilots with multiple SME clients, measuring payment planning time, reconciliation effort and missed deadlines before evaluating a recurring B2B subscription. Customer validation and revenue remain future work.

## 03. Live demo

<img src="assets/readme/chapter-03.gif" alt="" width="100%">

[Open the deployed app](https://arthnex-bay.vercel.app/login) · [Watch the 2:51 submission video](https://youtu.be/Lr9TPFR8jeo)

1. **Launch Isolated Demo** to create a private, synthetic workspace.
2. In **Tax Optimizer**, switch the budget from ₹13L to ₹7L and then ₹18.5L.
3. Open **AI Financial Copilot**, ask “Which invoice should I pay first and why?” and inspect its evidence and audit trail.

The previous live audit measured demo launch at ~1.9 seconds (sign-in 1,103 ms, seed 399 ms, workspace load 419 ms). The video uses genuine AI output, with waiting time shortened for presentation. This edit does not claim a one-second live response.

### Product screenshots

<img src="assets/readme/pulse.gif" alt="" width="176">

Existing genuine screenshots from the prior local Chrome baseline using synthetic demo data.

**Tax Optimizer — ₹18.5L scenario**

![ArthNex optimizer showing available cash and estimated tax impact](assets/screenshots/tax-optimizer-budget.png)

**Financial Copilot — evidence-backed response**

![ArthNex Financial Copilot showing its response and evidence table](assets/screenshots/v41_copilot_natural_1440x900.png)

<details>
<summary>More product screenshots (dashboard, reconciliation, ledger and mobile)</summary>

| Dashboard | Decision Desk |
| --- | --- |
| ![Desktop dashboard](assets/screenshots/dashboard-desktop.png) | ![Durable three-way matching](assets/screenshots/decision-desk-3way-match.png) |

| Partial payment | Reversal |
| --- | --- |
| ![Payment ledger after partial payment](assets/screenshots/invoice-audit-payment-ledger.png) | ![Payment ledger after reversal](assets/screenshots/invoice-audit-payment-reversed.png) |

| Audit history | Mobile |
| --- | --- |
| ![Workspace audit history](assets/screenshots/workspace-audit-history.png) | ![Mobile dashboard prior local baseline](assets/screenshots/dashboard-mobile.png) |

</details>

<details>
<summary>Detailed judge walkthrough</summary>

1. Launch the isolated demo (anonymous Supabase Auth identity). No shared password or Vercel login.
2. Dashboard: see ₹36L outstanding, ₹1.5L paid, ₹0 overdue as of 2027-03-23, and ₹3,02,016 estimated tax impact at ₹13L.
3. Inspect KAV-2027-0402 for its 45-day cap and PO mismatch; review SHR-2027-0309 for disputed pause tracking.
4. Inspect PO → goods receipt → invoice matching, including durable allocations.
5. Compare the three budget scenarios in Tax Optimizer.
6. Ask Copilot about payment priority or paid totals, including in Hinglish. A request to delete an invoice should be refused in read-only mode.
7. Record a sample ₹2L payment against APX and reverse it to restore ₹12L outstanding while retaining audit history.
8. Use **Reset Demo Data** to rebuild only your isolated workspace.

</details>

## 04. System architecture

<img src="assets/readme/chapter-04.gif" alt="" width="100%">

![System architecture showing Next.js UI, auth and RLS, PostgreSQL, deterministic engine, API routes, and registered-user notifications](assets/readme/system-architecture.svg)

The Vercel-hosted Next.js application uses Supabase Auth and PostgreSQL 17 in Mumbai. Row Level Security scopes data access to the authorized workspace. Financial calculations stay in TypeScript and PostgreSQL.

| Component | Responsibility |
| --- | --- |
| [Optimizer](src/lib/arbitrage.ts) | Deadline and interest calculations; branch-and-bound for N ≤ 25 and scaled DP fallback for N > 25 |
| [Decision support](src/lib/decisionSupport.ts) | Invoice trace, receipt matching, forecast and reconciliation pack |
| [Assistant API](src/app/api/assistant/route.ts) | Read-only Copilot with workspace authorization |
| [Invoice extraction API](src/app/api/extract-invoice/route.ts) | PDF/TXT text extraction with Groq and deterministic parser fallback |
| PostgreSQL and RPCs | RLS, payment ledger, audit, atomic matching and budgets |
| Vercel cron and Brevo | Alerts/retry processing restricted to verified registered workspaces |

## 05. Hybrid AI Copilot

<img src="assets/readme/chapter-05.gif" alt="" width="100%">

![Copilot architecture showing question, optional planning, authorized read-only tools, Groq/Gemini sequential routing, validation and final evidence-backed answer](assets/readme/copilot-architecture.svg)

### How it works

<img src="assets/readme/pulse.gif" alt="" width="176">

1. Resolve the authorized workspace and classify the question; the optional semantic planner can choose up to three calls from the nine-tool read-only allowlist.
2. Execute validated tools against deterministic workspace facts.
3. Route AI synthesis through **Groq → Gemini** sequential failover.
4. Validate the narrative against known facts and return the explanation with supporting evidence or a deterministic fallback.

The provider order is `groq-1 → gemini-1 → groq-2 → gemini-2`, with cooldowns, a circuit breaker, single-flight half-open probes, and no simultaneous fan-out.

### Safeguards and evaluation

<img src="assets/readme/pulse.gif" alt="" width="176">

- Runtime models: Groq `openai/gpt-oss-120b` / `openai/gpt-oss-20b`; Gemini `gemini-3.1-flash-lite`.
- [Read-only tools](src/lib/copilotTools.ts) cannot execute arbitrary SQL, modify records, execute payments or send email.
- [AI router](src/lib/security/ai/router.ts) uses durable atomic session/global budgets and concurrency leases in migration `023_durable_ai_budgets.sql`.
- Prior V6.0 audit: **11/12 passed, 1 partial**, including genuine Groq → Gemini failover, Hinglish and a read-only refusal. No leaked leases were observed.

<details>
<summary>Live evaluation details and the known partial case</summary>

Prior audit measured deterministic greetings at 268–274 ms with no tokens spent. Product help, payment priority, follow-up, confirmed paid amount (₹3.5L after a sample ₹2L payment), disputed/mismatched records, Hinglish and write-refusal probes passed. Cross-tenant requests returned HTTP 404 (177–183 ms). Session limit 15/hr, global limit 60/hr, with zero leaked leases observed.

**Partial:** “What if I only have 7 lakh cash available?” returned the default ₹13L view during failover instead of passing `what_if_budget: 700000`. Use the **Tax Optimizer UI** for verified interactive budget comparisons.

</details>

## 06. Core features and security

<img src="assets/readme/chapter-06.gif" alt="" width="100%">

### Product modules

<img src="assets/readme/pulse.gif" alt="" width="176">

| Module | What it does |
| --- | --- |
| Dashboard | Surfaces outstanding balances, deadline risk and tax timing estimates |
| Invoices | Tracks statutory deadlines, discrepancies, duplicate risk and payment/reversal history |
| Purchase Orders / MSME Vendors | Manages vendor eligibility records, POs and related matching evidence |
| Decision Desk | Durable invoice–PO–goods receipt matching, forecasts and audit packs |
| Tax Optimizer | Recommends eligible whole-invoice payments under a limited budget |
| Financial Copilot | Evidence-backed read-only explanations in English or Hinglish |
| Compliance Reports | Draft preparation exports and internal audit notes for review |

### Security and governance

<img src="assets/readme/pulse.gif" alt="" width="176">

| Protection | Verified or documented boundary |
| --- | --- |
| Tenant isolation | RLS-protected anonymous sandboxes; zero cross-reads/updates observed in prior live audit |
| Registered onboarding | Confirmed email required; new workspaces start empty |
| Three-way matching | Atomic RPCs, row locks, idempotent request IDs and SKU/price/tax/quantity checks |
| Least privilege | Explicit service-role grants; supports hosted Supabase with automatic API grants disabled |
| Rate limiting | Distributed hashed limits fail closed when the server secret is missing |
| Notifications | Sandbox/anonymous send requests blocked (403); invalid cron secret rejected (401) |
| Payments | User-controlled entries and reversals preserve immutable audit records |

Registered-user invoice extraction uses a provider plus deterministic parser fallback; demo extraction is simulated. The Copilot, in contrast, was tested with live inference. No automatic bank transfer or official government filing is implied.

## 07. Tech stack

<img src="assets/readme/chapter-07.gif" alt="" width="100%">

| Layer | Technology |
| --- | --- |
| Frontend | Next.js 15 App Router · React 19 · TypeScript · Tailwind CSS 4 · Lucide |
| Server and financial logic | Next.js route handlers · deterministic TypeScript · PostgreSQL RPCs |
| Data and identity | PostgreSQL 17 · Supabase Auth · RLS |
| Runtime AI | Groq · Google Gemini |
| Document intake | PDF.js · text parser |
| Deployment and email | Vercel Mumbai · Supabase Mumbai · Brevo |
| Engineering and tests | Node.js test runner · pgTAP · GitHub Actions · ESLint · TypeScript · Gitleaks |
| Development AI assistance | Google Antigravity (Gemini) · ChatGPT · OpenAI Codex |

Runtime AI is separate from the AI-assisted development and video workflow. Financial arithmetic remains deterministic.

## 08. Testing and verification

<img src="assets/readme/chapter-08.gif" alt="" width="100%">

**Latest passing main CI:** [Run #53128201759](https://github.com/anuawate565-Ani/ArthNex/actions/runs/53128201759) · [commit 5ed2869](https://github.com/anuawate565-Ani/ArthNex/commit/5ed2869b55f69879eb07dfa5944e46424bc1dc9a) · 4/4 jobs confirmed.

**Previously live-audited code release:** [bb08967](https://github.com/anuawate565-Ani/ArthNex/commit/bb08967b0275c64377cbd109a92de0970a6252ec) · [CI #53116898229](https://github.com/anuawate565-Ani/ArthNex/actions/runs/53116898229). The later main changes were documentation/license maintenance.

| CI job | Recorded release evidence |
| --- | --- |
| verify | Format, lint, typecheck, 323/323 Node tests (61 suites), coverage, production build (13/13 routes) |
| database-tests | PostgreSQL 17.12, 24/24 migrations, 20/20 pgTAP suites, rollback/reapply 009–024 |
| security-audit | npm audit: zero high or critical findings at recorded release |
| secret-scan | Gitleaks v8.30.1, SHA-256 verified CLI; no real secrets detected in recorded release |

<details>
<summary>Prior live audit (V6.0, 2027-01-01)</summary>

- Six live routes returned HTTP 200; strict CSP; Vercel runtime and edge bom1, hosted Supabase ap-south-1.
- Client bundle scan: 12/12 chunks, zero actual leaked secrets.
- Judge isolation, payment and reversal, API authorization and bounded live Copilot were checked.
- Copilot: 11/12 passed, 1 partial (see section 05).
- The deployed login copy still describes demo AI as simulated; prior audit confirmed live Copilot inference. The current runtime mode was not re-probed during this documentation review.
- Live interactive Chrome checks on four viewport sizes remained pending during the prior automated audit due to unavailable remote debugging. Local screenshots are not equivalent to this check.

See [RELEASE_READINESS.md](RELEASE_READINESS.md) for historical readiness notes and [RELEASE_MANIFEST.md](RELEASE_MANIFEST.md). The V6.0 acceptance report, recording guide and submission checklist were local sanitized reports and are not presented as public links.

</details>

## 09. Setup and limitations

<img src="assets/readme/chapter-09.gif" alt="" width="100%">

### Quick start

<img src="assets/readme/pulse.gif" alt="" width="176">

Prerequisites: Node.js/npm, a fresh or backed-up PostgreSQL 17 / Supabase project and your own configuration. No real credentials belong in Git.

```bash
git clone https://github.com/anuawate565-Ani/ArthNex.git
cd ArthNex
npm ci
cp .env.example .env.local
# Configure your own environment and apply migrations in numeric order.
npm run dev
```

Open `http://localhost:3000`. In PowerShell, use `Copy-Item .env.example .env.local` instead of `cp` if preferred.

<details>
<summary>Environment variable names (never publish keys)</summary>

Full template: [.env.example](.env.example).

| Scope | Variables |
| --- | --- |
| Browser-safe | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (legacy anon JWT or new publishable key) |
| Server-only Supabase | `SUPABASE_SERVICE_ROLE_KEY` (legacy service-role JWT or new secret key) |
| Server-only AI | `GROQ_API_KEY`, `GROQ_API_KEY_1`, `GROQ_API_KEY_2`, `GEMINI_API_KEY_1`, `GEMINI_API_KEY_2`, `GROQ_MODEL`, `GEMINI_MODEL`, `AI_PROVIDER_ORDER`, `AI_LIVE_DEMO_ENABLED`; optional `AI_*` model/slot/budget/cooldown settings are in the template |
| Server-only security | `RATE_LIMIT_HASH_SECRET` (≥16 chars), `CRON_SECRET` (≥32 random bytes), `TRUSTED_PROXY_HEADER` (`x-real-ip`) |
| Server-only notification | `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `ALERT_RECIPIENT_EMAIL` |

</details>

<details>
<summary>Database migrations and rollback</summary>

Apply [001–024 migrations](supabase/migrations) in numeric order to a fresh or backed-up database; exclude `*_rollback.sql` in forward application.

| Migration range | Purpose |
| --- | --- |
| 001–002 | Core tables, RBI rates, statutory triggers, RLS, sandbox RPCs |
| 003–004 | Fail-closed company creation, immutable flags, alert claim tokens |
| 005–009 | PO/invoice/payment/evidence, duplicate guards and audit integrity |
| 010–015 | `010_notification_retry_queue.sql`, GST persistence, distributed rate limits, lifecycle and synthetic seed |
| 016–019 | Email verification, workspace provisioning, GST checks and Decision Desk |
| 020–022 | Durable three-way matching, line integrity, idempotency and PO binding |
| 023 | `023_durable_ai_budgets.sql` atomic budgets and leases |
| 024 | `024_service_role_explicit_grants.sql` least-privilege grants |

Paired rollback scripts exist for 006–024; 009–024 were rollback/reapply tested by CI. After applying migrations via psql, run `NOTIFY pgrst, 'reload schema';`. Review and back up before rollback.

</details>

<details>
<summary>Run verification locally</summary>

```bash
npm run format:check
npm run typecheck
npm run lint
npm test
npm run test:coverage
node scripts/check-release-files.mjs
npm run build
```

Recorded manifest coverage: 219/219 tracked files, 24/24 migrations, 20/20 pgTAP suites.

</details>

### Known limitations

<img src="assets/readme/pulse.gif" alt="" width="176">

- **Live viewport check:** four sizes (1920×1080, 1366×768, 768×1024, 390×844) remain pending manual confirmation from the prior audit.
- **Copilot what-if:** one live probe returned the default budget; use Tax Optimizer for exact what-if scenarios.
- **Data verification:** government Udyam/GST/MCA checks are manual; image-only PDFs return `422 OCR_REQUIRED`; only extracted text excerpts and SHA-256 hashes are stored, no file-blob storage.
- **Auth CAPTCHA:** UI token integration is not implemented; keep Supabase CAPTCHA disabled until the login/signup widget and token handling are wired.
- **Sandbox cleanup:** admin deletion can fail for anonymous users owning sandbox rows because `guard_discrepancy_integrity` uses SECURITY INVOKER; the prior controlled postgres cascade succeeded.
- **Cron:** `vercel.json` schedules daily jobs at 09:00 and 10:00 UTC, compatible with the recorded Hobby deployment.
- **Commercial validation:** pilots and customer research are proposed; no verified revenue or adoption claim.

## 10. Credits and license

<img src="assets/readme/chapter-10.gif" alt="" width="100%">

**Original baseline:** Copyright (c) 2026 Sahil Gunjite (commits `3f51bba`–`3a113cd`). The original [MIT License](LICENSE) remains unchanged.

**Subsequent development and release:** Aniruddha Raghunath Awate ([anuawate565-Ani](https://github.com/anuawate565-Ani)) maintained security hardening, migrations 003–024, least-privilege grants, isolated Judge Demo, Decision Desk, durable three-way matching, Hybrid AI Copilot V3–V4.1 with durable budgets, Mumbai cloud deployment, testing, CI and release documentation.

**AI disclosure:** Google Antigravity (Gemini), ChatGPT and OpenAI Codex assisted development, test generation, QA, documentation and video production. Runtime Groq/Gemini inference is bounded, evidence-backed and read-only for Copilot. The demo uses synthetic records; AI-response waiting time was shortened in the video for presentation.

[Live application](https://arthnex-bay.vercel.app) · [Walkthrough](https://youtu.be/Lr9TPFR8jeo) · [CI](https://github.com/anuawate565-Ani/ArthNex/actions/runs/53128201759) · [MIT License](LICENSE)

