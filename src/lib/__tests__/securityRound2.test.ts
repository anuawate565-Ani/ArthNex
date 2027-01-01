import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRbiBankRate, runLiquidityArbitrage } from "../arbitrage.ts";
import { buildForm3CdClause22AuditNote } from "../exports.ts";
import { parseInvoiceStructured } from "../ruleParser.ts";
import { resetRateLimitStore } from "../rateLimit.ts";
import { handleUserSendAlerts } from "../security/alertsHandler.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import { createDistributedRateLimiter } from "../security/distributedRateLimit.ts";
import { errorResponse, GENERIC_ERRORS } from "../security/errors.ts";
import { handleExtractInvoice } from "../security/extractHandler.ts";
import type { Company, Invoice, RbiBankRate, Vendor } from "../types.ts";

const CO_PROD_ID = "11111111-1111-4111-8111-111111111101";
const CO_SANDBOX_ID = "11111111-1111-4111-8111-111111111102";
const USER_ID = "22222222-2222-4222-8222-222222222201";
const ANON_ID = "22222222-2222-4222-8222-222222222202";
const VENDOR_ID = "33333333-3333-4333-8333-333333333301";
const INV_ID = "44444444-4444-4444-8444-444444444401";

const VENDOR: Vendor = {
  id: VENDOR_ID,
  company_id: CO_PROD_ID,
  name: "Apex Tools",
  udyam_number: "UDYAM-MH-26-0011223",
  udyam_format_valid: true,
  udyam_registration_date: "2022-01-01",
  enterprise_tier: "Micro",
  activity_type: "Manufacturing",
  supplier_eligibility_status: "Eligible",
  eligibility_reason: null,
  eligibility_source: "Manual",
  eligibility_verified_at: "2027-01-10T00:00:00Z",
  is_43bh_eligible: true,
  created_at: "2027-01-01T00:00:00Z",
};

const INVOICE: Invoice = {
  id: INV_ID,
  company_id: CO_PROD_ID,
  vendor_id: VENDOR_ID,
  vendor: VENDOR,
  invoice_number: "R2-INV-1",
  amount: 100000,
  delivery_date: "2027-02-01",
  written_objection_date: null,
  objection_resolution_date: null,
  deemed_acceptance_date: "2027-02-16",
  acceptance_date: "2027-02-16",
  statutory_appointed_day: "2027-02-17",
  has_written_agreement: true,
  agreed_credit_days: 30,
  final_statutory_payment_deadline: "2027-03-18",
  interest_commencement_date: "2027-03-19",
  rule_applied_note: "Written 30d",
  status: "Pending",
  paid_date: null,
  alert_15d_sent: false,
  alert_15d_claimed_at: null,
  alert_5d_sent: false,
  alert_5d_claimed_at: null,
  created_at: "2027-02-01T00:00:00Z",
};

const SANDBOX_COMPANY: Company = {
  id: CO_SANDBOX_ID,
  owner_id: ANON_ID,
  is_sandbox: true,
  name: "Judge Demo (Judge Sandbox)",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 1300000,
  rbi_bank_rate_override: null,
  created_at: "2027-01-01T00:00:00Z",
};

const VERIFIED_RATE: RbiBankRate = {
  id: "r-v1",
  rate_percent: 6.25,
  effective_from: "2026-12-04",
  effective_to: null,
  source_url: "https://www.rbi.org.in",
  verified_at: "2026-12-04T00:00:00Z",
  verification_status: "VERIFIED",
};

const STALE_RATE: RbiBankRate = {
  id: "r-old",
  rate_percent: 5.15,
  effective_from: "2022-01-01",
  effective_to: "2023-12-31",
  source_url: "https://www.rbi.org.in/old",
  verified_at: "2022-01-01T00:00:00Z",
  verification_status: "VERIFIED",
};

const UNVERIFIED_RATE: RbiBankRate = {
  id: "r-unv",
  rate_percent: 7.5,
  effective_from: "2026-01-01",
  effective_to: null,
  source_url: "https://example.test",
  verified_at: "2026-01-01T00:00:00Z",
  verification_status: "UNVERIFIED",
};

describe("Security Remediation Round 2 regression suite", () => {
  it("AUD-H-01: anonymous demo sessions use deterministic simulation with zero live Groq calls", async () => {
    resetRateLimitStore();
    let groqCalls = 0;

    // 1. Extract invoice demo simulation path succeeds for anonymous sandbox owner without calling Groq
    const extractRes = await handleExtractInvoice(
      new Request("https://app.example/api/extract-invoice", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer anon-tok",
        },
        body: JSON.stringify({
          text: "Invoice No: DEMO-1\nAmount: ₹50,000\nDelivery Date: 2027-02-10",
        }),
      }),
      {
        allowAnonymousDemoSimulation: true,
        authVerifier: {
          async getUser() {
            return {
              user: { id: ANON_ID, isAnonymous: true, emailConfirmed: false },
              error: false,
            };
          },
        },
        findOwnedWorkspace: async () => ({
          id: CO_SANDBOX_ID,
          ownerId: ANON_ID,
          isSandbox: true,
        }),
        groqApiKey: "must-never-be-called",
        fetchImpl: async () => {
          groqCalls++;
          throw new Error("Groq must never be called for anonymous demo");
        },
      }
    );
    assert.equal(extractRes.status, 200);
    assert.equal(extractRes.body.source, "rules_fallback");
    assert.equal(extractRes.body.demoSimulated, true);
    assert.equal(groqCalls, 0);

    // 2. Anonymous demo session pointing at a non-sandbox company is blocked (403)
    const nonSbRes = await handleExtractInvoice(
      new Request("https://app.example/api/extract-invoice", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer anon-tok",
        },
        body: JSON.stringify({ text: "Invoice No: PROD-1\nAmount: ₹50,000" }),
      }),
      {
        allowAnonymousDemoSimulation: true,
        authVerifier: {
          async getUser() {
            return {
              user: { id: ANON_ID, isAnonymous: true, emailConfirmed: false },
              error: false,
            };
          },
        },
        findOwnedWorkspace: async () => ({
          id: CO_PROD_ID,
          ownerId: ANON_ID,
          isSandbox: false,
        }),
        groqApiKey: "must-never-be-called",
      }
    );
    assert.equal(nonSbRes.status, 403);
    assert.equal(groqCalls, 0);

    // 3. Assistant anonymous demo returns deterministic simulation without calling Groq
    const assistRes = await handleAssistantQuery(
      new Request("https://app.example/api/assistant", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer anon-tok",
        },
        body: JSON.stringify({
          companyId: CO_SANDBOX_ID,
          question: "Which invoice is urgent?",
          asOfDate: "2027-03-23",
        }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: ANON_ID, isAnonymous: true, emailConfirmed: false },
              error: false,
            };
          },
        },
        repo: {
          findAuthorizedCompany: async () => SANDBOX_COMPANY,
          loadCompanyWorkspace: async () => ({
            invoices: [INVOICE],
            purchaseOrders: [],
            rbiRates: [VERIFIED_RATE],
          }),
        },
        groqApiKey: "must-never-be-called",
        fetchImpl: async () => {
          groqCalls++;
          throw new Error("Groq must never be called for anonymous demo");
        },
      }
    );
    assert.equal(assistRes.status, 200);
    assert.equal(assistRes.body.source, "deterministic");
    assert.equal(assistRes.body.demoSimulated, true);
    assert.equal(groqCalls, 0);
  });

  it("AUD-H-02: blocks unconfirmed non-anonymous users on extract, assistant, and send-alerts", async () => {
    resetRateLimitStore();
    const unconfirmedVerifier = {
      async getUser() {
        return {
          user: { id: USER_ID, isAnonymous: false, emailConfirmed: false },
          error: false,
        };
      },
    };

    const eRes = await handleExtractInvoice(
      new Request("https://app.example/api/extract-invoice", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer unconfirmed-tok",
        },
        body: JSON.stringify({ text: "Invoice No: X1\nAmount: ₹5,000" }),
      }),
      {
        authVerifier: unconfirmedVerifier,
        findOwnedWorkspace: async (ownerId) => ({
          id: CO_PROD_ID,
          ownerId,
          isSandbox: false,
        }),
        groqApiKey: "unused",
      }
    );
    assert.equal(eRes.status, 403);
    assert.equal(eRes.body.error, GENERIC_ERRORS.emailUnverified);

    const aRes = await handleAssistantQuery(
      new Request("https://app.example/api/assistant", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer unconfirmed-tok",
        },
        body: JSON.stringify({ question: "Total due?" }),
      }),
      {
        authVerifier: unconfirmedVerifier,
        repo: {
          findAuthorizedCompany: async () => null,
          loadCompanyWorkspace: async () => ({
            invoices: [],
            purchaseOrders: [],
            rbiRates: [],
          }),
        },
        groqApiKey: "unused",
      }
    );
    assert.equal(aRes.status, 403);
    assert.equal(aRes.body.error, GENERIC_ERRORS.emailUnverified);

    const sRes = await handleUserSendAlerts(
      new Request("https://app.example/api/send-alerts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer unconfirmed-tok",
        },
        body: JSON.stringify({ companyId: CO_PROD_ID }),
      }),
      {
        authVerifier: unconfirmedVerifier,
        env: {
          brevoApiKey: "unused",
          brevoSenderEmail: "a@example.test",
          alertRecipientEmail: "b@example.test",
        },
        repo: {
          findOwnedCompany: async () => null,
          listProductionCompanies: async () => [],
          listRbiBankRates: async () => [],
          listPendingInvoices: async () => [],
          claimInvoiceAlert: async () => ({ status: "claimed" }),
          markInvoiceAlertSent: async () => ({ status: "updated" }),
          releaseInvoiceAlertClaim: async () => ({ status: "released" }),
        },
      }
    );
    assert.equal(sRes.status, 403);
    assert.equal(sRes.body.error, GENERIC_ERRORS.emailUnverified);
  });

  it("AUD-M-01: rejects POST /api/send-alerts for is_sandbox = true workspaces even for confirmed users", async () => {
    resetRateLimitStore();
    let brevoCalls = 0;
    const res = await handleUserSendAlerts(
      new Request("https://app.example/api/send-alerts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer confirmed-tok",
        },
        body: JSON.stringify({ companyId: CO_SANDBOX_ID }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: USER_ID, isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          },
        },
        env: {
          brevoApiKey: "test-key",
          brevoSenderEmail: "a@example.test",
          alertRecipientEmail: "b@example.test",
        },
        repo: {
          findOwnedCompany: async () => ({
            id: CO_SANDBOX_ID,
            owner_id: USER_ID,
            is_sandbox: true,
            name: "Sandbox Co",
            tax_regime: "ITA_2025_37_2_G",
            tax_slab_rate: 25.168,
            rbi_bank_rate_override: null,
          }),
          listProductionCompanies: async () => [],
          listRbiBankRates: async () => [VERIFIED_RATE],
          listPendingInvoices: async () => [],
          claimInvoiceAlert: async () => ({ status: "claimed" }),
          markInvoiceAlertSent: async () => ({ status: "updated" }),
          releaseInvoiceAlertClaim: async () => ({ status: "released" }),
        },
        fetchImpl: async () => {
          brevoCalls++;
          return new Response("{}", { status: 201 });
        },
      }
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.error, GENERIC_ERRORS.sandboxAlertsForbidden);
    assert.equal(brevoCalls, 0);
  });

  it("AUD-M-02 / R3-M-01: never uses stale, unverified, or hardcoded RBI rates in arbitrage or audit note exports", () => {
    const stale = resolveRbiBankRate([STALE_RATE], "2027-03-23", null);
    assert.equal(stale.status, "unavailable");
    assert.equal(stale.ratePercent, null);
    assert.equal(stale.effectiveFrom, null);
    assert.equal(stale.sourceUrl, null);

    const unverified = resolveRbiBankRate([UNVERIFIED_RATE], "2027-03-23", null);
    assert.equal(unverified.status, "unavailable");
    assert.equal(unverified.ratePercent, null);
    assert.equal(unverified.sourceUrl, null);

    const verified = resolveRbiBankRate(
      [STALE_RATE, UNVERIFIED_RATE, VERIFIED_RATE],
      "2027-03-23",
      null
    );
    assert.equal(verified.status, "verified");
    assert.equal(verified.ratePercent, 6.25);
    assert.equal(verified.effectiveFrom, "2026-12-04");
    assert.equal(verified.sourceUrl, "https://www.rbi.org.in");

    const noteMissing = buildForm3CdClause22AuditNote({
      company: null,
      invoice: INVOICE,
      allocation: undefined,
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });
    assert.match(noteMissing, /Unavailable/);
    assert.doesNotMatch(noteMissing, /18\.75%/);
    assert.doesNotMatch(noteMissing, /20\.45%/);

    const summary = runLiquidityArbitrage({
      invoices: [INVOICE],
      availableCashBudget: 200000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [VERIFIED_RATE],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    const noteVerified = buildForm3CdClause22AuditNote({
      company: null,
      invoice: INVOICE,
      allocation: summary.allocations[INV_ID],
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });
    assert.match(noteVerified, /Verified RBI rate effective 2026-12-04/);
    assert.match(noteVerified, /https:\/\/www\.rbi\.org\.in/);
  });

  it("AUD-L-01, AUD-L-05 & AUD-L-09: rejects negative legacy amount, emits Retry-After on 503, and requires HMAC secret when required", async () => {
    const negParsed = parseInvoiceStructured("Invoice Amount: -5000");
    assert.equal(negParsed.legacy.data.amount, null);
    assert.equal(negParsed.amountResult.status, "ok");
    assert.equal(negParsed.amountResult.value?.amountMinor, -500000);

    const err503 = errorResponse(503, GENERIC_ERRORS.rateLimiterUnavailable);
    assert.equal(err503.headers?.["Retry-After"], "30");
    const err503Custom = errorResponse(503, GENERIC_ERRORS.rateLimiterUnavailable, {
      retryAfterSeconds: 45,
    });
    assert.equal(err503Custom.headers?.["Retry-After"], "45");

    let rpcCalled = false;
    const prodLimiter = createDistributedRateLimiter({
      requireSecret: true,
      hmacSecret: "",
      executeRpc: async () => {
        rpcCalled = true;
        return { data: [], error: null };
      },
    });
    const resNoSecret = await prodLimiter({
      key: "ip:1.2.3.4",
      maxRequests: 10,
      windowMs: 60000,
    });
    assert.equal(resNoSecret.allowed, false);
    assert.equal(resNoSecret.unavailable, true);
    assert.equal(rpcCalled, false);
  });
});
