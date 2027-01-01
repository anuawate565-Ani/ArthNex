import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  detectProductTopic,
  editDistance,
  mentionsProductNameFuzzy,
} from "../arthnexProductKnowledge.ts";
import {
  executeAllowlistedCopilotTool,
  validatePlannedToolCalls,
} from "../copilotTools.ts";
import { answerFinancialQuestionDeterministic } from "../financialAssistant.ts";
import { resetRateLimitStore } from "../rateLimit.ts";
import { createDurableAiBudgetClient } from "../security/ai/distributedBudget.ts";
import { loadAiRouterConfig } from "../security/ai/config.ts";
import { AiProviderRouter } from "../security/ai/router.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import type { Company, Invoice, PurchaseOrder, RbiBankRate } from "../types.ts";

const CO_ID = "11111111-1111-4111-8111-111111111111";
const AS_OF = "2027-03-23";

const COMPANY: Company = {
  id: CO_ID,
  owner_id: "u-v41",
  is_sandbox: false,
  name: "Sahyadri Precision Eval",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 1300000,
  rbi_bank_rate_override: null,
  created_at: "2027-01-01T00:00:00Z",
};

const RATES: RbiBankRate[] = [
  {
    id: "r1",
    rate_percent: 6.25,
    effective_from: "2026-12-04",
    effective_to: null,
    source_url: "https://www.rbi.org.in",
    verified_at: "2026-12-04T00:00:00Z",
    verification_status: "VERIFIED",
  },
];

const V1 = {
  id: "v1",
  company_id: CO_ID,
  name: "Apex Precision Tools",
  udyam_number: "UDYAM-MH-26-0048291",
  udyam_format_valid: true,
  udyam_registration_date: "2021-04-12",
  enterprise_tier: "Micro" as const,
  activity_type: "Manufacturing" as const,
  supplier_eligibility_status: "Eligible" as const,
  eligibility_reason: null,
  eligibility_source: "Portal" as const,
  eligibility_verified_at: null,
  is_43bh_eligible: true,
  created_at: "2027-01-01T00:00:00Z",
};

const V2 = {
  ...V1,
  id: "v2",
  name: "Kaveri Industrial Packaging",
  udyam_number: "UDYAM-MH-26-0089142",
  enterprise_tier: "Small" as const,
};

const INVOICES: Invoice[] = [
  {
    id: "inv-1",
    company_id: CO_ID,
    vendor_id: "v1",
    invoice_number: "APX-2027-0118",
    amount: 1200000,
    paid_amount: 0,
    delivery_date: "2027-02-10",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2027-02-10",
    acceptance_date: "2027-02-10",
    statutory_appointed_day: "2027-02-26",
    has_written_agreement: true,
    agreed_credit_days: 45,
    final_statutory_payment_deadline: "2027-03-27",
    interest_commencement_date: "2027-03-28",
    rule_applied_note: "Sec 15 (45d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-10T00:00:00Z",
    po_number: "PO-2027-0102",
    po_match_status: "mismatch",
    duplicate_status: "none",
    discrepancies: [
      {
        id: "d1",
        company_id: CO_ID,
        invoice_id: "inv-1",
        category: "po_mismatch",
        severity: "high",
        title: "Exceeds PO total by ₹50,000",
        explanation: "Invoice exceeds PO.",
        expected_value: "1150000",
        actual_value: "1200000",
        status: "open",
        created_at: "2027-03-01T00:00:00Z",
        resolved_at: null,
      },
    ],
    vendor: V1,
    payments: [],
  },
  {
    id: "inv-2",
    company_id: CO_ID,
    vendor_id: "v2",
    invoice_number: "KAV-2027-0402",
    amount: 650000,
    paid_amount: 150000,
    delivery_date: "2027-01-15",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2027-01-15",
    acceptance_date: "2027-01-15",
    statutory_appointed_day: "2027-01-31",
    has_written_agreement: true,
    agreed_credit_days: 45,
    final_statutory_payment_deadline: "2027-03-01",
    interest_commencement_date: "2027-03-02",
    rule_applied_note: "Sec 15 (45d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-01-15T00:00:00Z",
    po_number: "PO-2027-0103",
    po_match_status: "matched",
    duplicate_status: "none",
    discrepancies: [],
    vendor: V2,
    payments: [
      {
        id: "p1",
        company_id: CO_ID,
        invoice_id: "inv-2",
        payment_date: "2027-02-20",
        amount: 150000,
        payment_mode: "NEFT",
        reference_number: "UTR-V41",
        status: "Confirmed",
        notes: null,
        created_at: "2027-02-20T00:00:00Z",
      },
    ],
  },
];

const POS: PurchaseOrder[] = [
  {
    id: "po-1",
    company_id: CO_ID,
    vendor_id: "v1",
    po_number: "PO-2027-0102",
    po_date: "2027-02-01",
    expected_delivery_date: null,
    agreed_credit_days: 45,
    has_written_agreement: true,
    currency: "INR",
    subtotal: 1150000,
    tax_amount: 0,
    total_amount: 1150000,
    status: "Open",
    notes: null,
    created_at: "2027-02-01T00:00:00Z",
    vendor: V1,
  },
];

const CTX = {
  company: COMPANY,
  invoices: INVOICES,
  purchaseOrders: POS,
  rbiRates: RATES,
  asOfDate: AS_OF,
};

describe("V4.1 — Conversational Intelligence, Product Knowledge, Tool Layer & Durable Budgets", () => {
  beforeEach(() => resetRateLimitStore());
  afterEach(() => resetRateLimitStore());

  it("handles screenshot defect queries, small talk, acknowledgements, and fuzzy product typos naturally", () => {
    const qHello = answerFinancialQuestionDeterministic({ ...CTX, question: "hello" });
    assert.equal(qHello.intent, "greeting");

    const qHow = answerFinancialQuestionDeterministic({
      ...CTX,
      question: "how are you",
    });
    assert.equal(qHow.intent, "small_talk");
    assert.doesNotMatch(qHow.answer, /couldn't tell/i);

    const qHinglishGreet = answerFinancialQuestionDeterministic({
      ...CTX,
      question: "kya haal hai",
    });
    assert.equal(qHinglishGreet.intent, "small_talk");

    const qAck = answerFinancialQuestionDeterministic({ ...CTX, question: "okay" });
    assert.equal(qAck.intent, "small_talk");

    const qTypo = answerFinancialQuestionDeterministic({
      ...CTX,
      question: "okay tell me about arthnec]x",
    });
    assert.equal(qTypo.intent, "product_help");
    assert.match(qTypo.answer, /MSME/i);
    assert.doesNotMatch(qTypo.answer, /couldn't tell/i);

    assert.equal(mentionsProductNameFuzzy("arthnexx"), true);
    assert.equal(mentionsProductNameFuzzy("arthanx"), true);
    assert.equal(mentionsProductNameFuzzy("weather"), false);
    assert.ok(editDistance("arthnex", "arthnecx") <= 1);
    assert.equal(
      detectProductTopic("How does ArthaNex 3-way match work?"),
      "three_way_match"
    );
    assert.equal(detectProductTopic("Explain ArthaNex security and RLS"), "security");
    assert.equal(
      detectProductTopic("Tell me about ArthaNex demo sandbox"),
      "demo_sandbox"
    );
  });

  it("strictly validates LLM tool calls against the read-only allowlist and blocks SQL/unknown tools", () => {
    const validated = validatePlannedToolCalls([
      { name: "execute_sql", args: { query: "DROP TABLE invoices" } },
      { name: "delete_invoice", args: { id: "inv-1" } },
      { name: "get_liquidity_recommendations", args: { what_if_budget: 700000 } },
      { name: "list_vendors", args: { vendor_query: "apx" } },
      { name: "get_product_knowledge", args: { topic: "tax_rules" } },
      { name: "get_portfolio_summary", args: {} }, // clamped to 3
    ]);
    assert.equal(validated.length, 3);
    assert.deepEqual(
      validated.map((t) => t.name),
      ["get_liquidity_recommendations", "list_vendors", "get_product_knowledge"]
    );
  });

  it("executes all 9 allowlisted read-only tools accurately with deterministic figures", () => {
    const port = executeAllowlistedCopilotTool({ name: "get_portfolio_summary" }, CTX);
    assert.equal(port.data.total_billed, 1850000);
    assert.equal(port.data.total_confirmed_paid, 150000);
    assert.equal(port.data.total_outstanding, 1700000);

    const invs = executeAllowlistedCopilotTool(
      { name: "list_invoices", args: { overdue_only: true } },
      CTX
    );
    assert.equal(invs.data.count, 1);

    const det = executeAllowlistedCopilotTool(
      { name: "get_invoice_detail", args: { invoice_number: "APX-2027-0118" } },
      CTX
    );
    assert.equal(det.data.found, true);
    assert.equal(det.data.outstanding_amount, 1200000);

    const vendors = executeAllowlistedCopilotTool(
      { name: "list_vendors", args: { vendor_query: "Kaveri" } },
      CTX
    );
    assert.equal(vendors.data.count, 1);

    const pos = executeAllowlistedCopilotTool({ name: "list_purchase_orders" }, CTX);
    assert.equal(pos.data.count, 1);

    const pays = executeAllowlistedCopilotTool(
      { name: "get_payments_and_reversals" },
      CTX
    );
    assert.equal(pays.data.count, 1);

    const disc = executeAllowlistedCopilotTool(
      { name: "list_discrepancies_and_disputes" },
      CTX
    );
    assert.equal((disc.data.open_discrepancies as unknown[]).length, 1);

    const whatIf = executeAllowlistedCopilotTool(
      { name: "get_liquidity_recommendations", args: { what_if_budget: 600000 } },
      CTX
    );
    assert.equal(whatIf.data.is_what_if_simulation, true);
    assert.equal(whatIf.data.budget_evaluated, 600000);

    const docs = executeAllowlistedCopilotTool(
      { name: "get_product_knowledge", args: { topic: "copilot" } },
      CTX
    );
    assert.equal(docs.data.topic, "copilot");
  });

  it("runs the full 2-stage LLM semantic planner for Hinglish and unseen queries with tool evidence", async () => {
    let callIdx = 0;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({
        env: { GROQ_API_KEY_1: "g1", AI_PROVIDER_ORDER: "groq-1" },
      }),
      fetchImpl: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      intent: "financial",
                      tools: [
                        {
                          name: "get_liquidity_recommendations",
                          args: { what_if_budget: 700000 },
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "- **Kaveri Industrial Packaging (KAV-2027-0402):** 500000 outstanding, deadline 2027-03-01.",
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });

    const res = await handleAssistantQuery(
      new Request("https://app.arthnex.test/api/assistant", {
        method: "POST",
        headers: {
          host: "app.arthnex.test",
          origin: "https://app.arthnex.test",
          authorization: "Bearer tok-ok",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          companyId: CO_ID,
          question: "agar sirf 7 lakh budget ho toh kaunsa bill pehle clear karu?",
          asOfDate: AS_OF,
        }),
      }),
      {
        aiRouter: router,
        enableToolPlanner: true,
        authVerifier: {
          getUser: async () => ({
            user: { id: "u-v41", isAnonymous: false, emailConfirmed: true },
            error: false,
          }),
        },
        repo: {
          findAuthorizedCompany: async () => COMPANY,
          loadCompanyWorkspace: async () => ({
            invoices: INVOICES,
            purchaseOrders: POS,
            rbiRates: RATES,
          }),
        },
      }
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.executionMode, "live_ai");
    assert.deepEqual(res.body.toolsUsed, ["get_liquidity_recommendations"]);
    assert.equal(callIdx, 2);
  });

  it("enforces durable budget client fail-closed behavior and guaranteed lease release", async () => {
    const missingSecret = createDurableAiBudgetClient({
      hmacSecret: "short",
      config: {
        globalScopeName: "g",
        sessionLimit: 2,
        sessionWindowMs: 60000,
        globalLimit: 5,
        globalWindowMs: 60000,
        maxSessionConcurrency: 1,
        maxGlobalConcurrency: 2,
        leaseTtlSeconds: 30,
      },
      consumeRpc: async () => ({ data: null, error: null }),
      releaseRpc: async () => ({ error: null }),
    });
    assert.equal((await missingSecret.consume("s1")).allowed, false);

    let releasedId: string | null = null;
    const okClient = createDurableAiBudgetClient({
      hmacSecret: "a-very-strong-hmac-secret-at-least-32-chars",
      config: {
        globalScopeName: "g",
        sessionLimit: 2,
        sessionWindowMs: 60000,
        globalLimit: 5,
        globalWindowMs: 60000,
        maxSessionConcurrency: 1,
        maxGlobalConcurrency: 2,
        leaseTtlSeconds: 30,
      },
      consumeRpc: async () => ({
        data: [
          {
            allowed: true,
            denied_scope: null,
            remaining_session: 1,
            remaining_global: 4,
            lease_id: "lease-xyz",
            retry_after_seconds: 0,
          },
        ],
        error: null,
      }),
      releaseRpc: async ({ p_lease_id }) => {
        releasedId = p_lease_id;
        return { error: null };
      },
    });
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({
        env: { GROQ_API_KEY_1: "g1", AI_PROVIDER_ORDER: "groq-1" },
      }),
      consumeExternalBudget: (k) => okClient.consume(k),
      releaseExternalLease: (id) => okClient.release(id),
      fetchImpl: async () => new Response("err", { status: 503 }),
    });
    await router.route({
      sessionKey: "s1",
      systemPrompt: "s",
      userPrompt: "u",
      history: [],
    });
    assert.equal(releasedId, "lease-xyz");
  });
});
