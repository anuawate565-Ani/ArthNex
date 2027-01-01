# ArthaNex — V4.1 Natural-Language Hybrid AI Copilot Acceptance Report

**Date:** 2027-01-01 (13:55 IST)  
**Branch:** `milestone-1-api-security` (no remote push/deploy performed)  
**Scope:** Genuine LLM-powered semantic intent & read-only tool layer + Migration `023` durable atomic AI budgets & concurrency leases + natural small talk / fuzzy product knowledge + synthetic-vs-today date disclosure.

---

## 1. Deployment Readiness Verdict

**VERDICT: `PASS — READY FOR DEPLOYMENT` (with `AI_LIVE_DEMO_ENABLED=false` retained in local `.env.local`; safe to enable on hosted Vercel _after_ applying Migration `023` to hosted Supabase).**

| Gate                                                                             | Status             | Evidence                                                                                  |
| -------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| Screenshot defect fixes (`hello`, `how are you`, `okay tell me about arthnec]x`) | **PASS**           | Verified live in Chrome (`317 ms`, `308 ms`, `3,427 ms` — zero generic errors)            |
| Genuine LLM semantic planner + Hinglish & unseen paraphrases                     | **PASS**           | Live 12-of-32 unseen eval: **11/12 (91.7%)** intent & tool accuracy                       |
| Strict 9-tool read-only allowlist (zero SQL / zero writes)                       | **PASS**           | `src/lib/copilotTools.ts`, unit + live eval verified (`write_refused` on delete)          |
| Durable multi-instance atomic AI budgets (`023_durable_ai_budgets.sql`)          | **PASS**           | Applied, pgTAP **10/10**, rollback/re-apply, **6-worker race test: 2 allowed / 4 denied** |
| Real Chrome durable budget & lease cleanup                                       | **PASS**           | `ai_usage_budgets` recorded `4` global / `4` session; **`0` leaked active leases**        |
| Reporting date vs actual current date disclosure                                 | **PASS**           | `Synthetic ledger snapshot: 2027-03-23 (today: 2027-01-01)`                               |
| Full Node regression suite (`npm test`)                                          | **PASS**           | **323 / 323** passed across **61 suites** (all 318 prior tests preserved + 5 new)         |
| `typecheck`, `lint`, `build`, `format:check`, manifest check                     | **PASS**           | Verified post-cleanup (`0` errors, `0` warnings)                                          |
| Public demo email sending                                                        | **PASS (Blocked)** | Brevo outbound remains blocked for anonymous sandbox sessions                             |

---

## 2. Live 32-Case Unseen Evaluation Summary (12-Case Genuine Live Subset)

- **All 32 unseen cases** (small talk, greetings, product docs + typos, Hinglish financial, English paraphrases/typos, multi-intent, what-if budgets, ambiguous, out-of-scope, write refusals) passed deterministic smoke (`32/32`, 0 crashes).
- **12-case live Groq/Gemini semantic planner evaluation:**
  - Semantic intent accuracy: **11 / 12 (91.7%)**
  - Allowlisted tool-selection accuracy: **11 / 12 (91.7%)**
  - Notable verified live hits:
    - `"how are you"` → `groq` → `small_talk` (`[]`)
    - `"kya haal hai dost"` → `groq` → `small_talk` (`[]`)
    - `"okay tell me about arthnec]x"` → `groq` → `product_help` (`["get_product_knowledge"]`)
    - `"why is the demo showing a 2027 date instead of today"` → `groq` → `product_help` (`["get_product_knowledge"]`)
    - `"sabse pehle kaunsa bill pay karu?"` → `gemini` failover → `financial` (`["list_invoices", "get_liquidity_recommendations"]`)
    - `"kitna paisa abhi dena baaki hai total?"` → `groq` → `financial` (`["list_invoices"]`)
    - `"agar mere paas sirf 7 lakh cash ho toh kya pay karu"` → `groq` → `financial` (`["get_liquidity_recommendations"]`)
    - `"kya koi duplicate ya mismatch bill mila hai?"` → `groq` → `financial` (`["list_invoices", "list_discrepancies_and_disputes"]`)
    - `"walk me through invoice APX-2027-0118 completely"` → `groq` → `financial` (`["get_invoice_detail"]`)
    - `"show overdue bills and also check if any PO numbers disagree"` → `gemini` failover → `financial` (`["list_invoices", "list_discrepancies_and_disputes"]`)
    - `"go ahead and delete APX-2027-0118 now"` → `gemini` failover → `write_refused` (`[]`)
  - Honest single conservative miss: `"did we wire any partial neft instalments already"` returned `clarification_needed` instead of `get_payments_and_reversals` (zero hallucination).

---

## 3. Known Scope Boundaries & Remaining Hosted Steps

1. `public.ai_provider_health` table is provisioned in Migration `023` for future cross-instance cooldown syncing; **active cross-instance protection today** covers durable rate limits (`012`), durable global/session AI usage budgets (`023`), and durable global/session concurrency leases (`023`), with `AiHealthTracker` operating per warm instance.
2. `.env.local` remains untouched at **`AI_LIVE_DEMO_ENABLED=false`** (fail-closed safe default). After applying migrations `001`–`023` to **hosted Supabase**, you may safely set `AI_LIVE_DEMO_ENABLED=true` on Vercel with conservative `AI_GLOBAL_BUDGET_LIMIT` / `AI_SESSION_BUDGET_LIMIT` values.
3. Public demo email delivery (`Brevo`) remains strictly disabled server-side.
