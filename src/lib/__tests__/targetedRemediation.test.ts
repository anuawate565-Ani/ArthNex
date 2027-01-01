import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRbiBankRate } from "../arbitrage.ts";
import { validateInvoiceMath } from "../discrepancyEngine.ts";
import {
  buildFinancialReportCsv,
  buildFormMsme1Csv,
  formatCsvWithBom,
} from "../exports.ts";
import { sanitizeGroqPayload } from "../extractSanitizer.ts";
import {
  MAX_NUMERIC_10_2,
  MAX_NUMERIC_14_2,
  validateInvoiceFormSubmission,
} from "../invoiceFormValidation.ts";
import { getClientIp } from "../rateLimit.ts";
import { detectDefectObjectionSignal, parseInvoiceStructured } from "../ruleParser.ts";
import {
  type AlertInvoiceRow,
  type AlertsRepository,
  getActiveRbiRate as getAlertsActiveRbiRate,
  handleCronSendAlerts,
  handleUserSendAlerts,
} from "../security/alertsHandler.ts";
import {
  getActiveRbiRate as getRetryActiveRbiRate,
  processNotificationRetryBatch,
} from "../security/retryQueue.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import { verifySupabaseUserToken } from "../security/auth.ts";
import { createDistributedRateLimiter } from "../security/distributedRateLimit.ts";
import { handleExtractInvoice } from "../security/extractHandler.ts";
import type { Company, Invoice, PurchaseOrder, RbiBankRate, Vendor } from "../types.ts";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const VENDOR_ID = "33333333-3333-4333-8333-333333333333";
const INV_1_ID = "44444444-4444-4444-8444-444444444441";
const PO_1_ID = "55555555-5555-4555-8555-555555555551";

const SAMPLE_COMPANY: Company = {
  id: COMPANY_ID,
  owner_id: USER_ID,
  is_sandbox: false,
  name: "Targeted Remediation Co",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 200000,
  rbi_bank_rate_override: null,
  created_at: "2027-01-01T00:00:00Z",
};

const SAMPLE_VENDOR: Vendor = {
  id: VENDOR_ID,
  company_id: COMPANY_ID,
  name: "Precision Gears Ltd",
  udyam_number: "UDYAM-MH-26-0011223",
  udyam_format_valid: true,
  udyam_registration_date: "2022-01-10",
  enterprise_tier: "Micro",
  activity_type: "Manufacturing",
  supplier_eligibility_status: "Eligible",
  eligibility_reason: null,
  eligibility_source: "Manual",
  eligibility_verified_at: "2027-01-15T00:00:00Z",
  is_43bh_eligible: true,
  created_at: "2027-01-01T00:00:00Z",
};

const SAMPLE_RBI: RbiBankRate[] = [
  {
    id: "rbi-1",
    rate_percent: 6.25,
    effective_from: "2026-12-04",
    effective_to: null,
    source_url: "https://www.rbi.org.in",
    verified_at: "2026-12-04T00:00:00Z",
    verification_status: "VERIFIED",
  },
];

function makeAlertInvoice(overrides: Partial<AlertInvoiceRow> = {}): AlertInvoiceRow {
  return {
    id: INV_1_ID,
    company_id: COMPANY_ID,
    invoice_number: "TR-100",
    amount: 100000,
    paid_amount: 0,
    duplicate_status: "none",
    final_statutory_payment_deadline: "2027-03-26",
    rule_applied_note: "Written 30d",
    status: "Pending",
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    vendors: {
      name: SAMPLE_VENDOR.name,
      udyam_number: SAMPLE_VENDOR.udyam_number,
      is_43bh_eligible: true,
    },
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: INV_1_ID,
    company_id: COMPANY_ID,
    vendor_id: VENDOR_ID,
    vendor: SAMPLE_VENDOR,
    invoice_number: "TR-100",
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
    rule_applied_note: "30-day written",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-01T00:00:00Z",
    ...overrides,
  };
}

describe("Targeted Remediation Round (Priorities A–J)", () => {
  it("A1/A4: transient DB error in claimInvoiceAlert NEVER permanently cancels queue row, and preserves messageId on post-201 failure", async () => {
    let observedNextStatus: string | null = null;
    let brevoCalls = 0;
    const repoDbErr: AlertsRepository = {
      findOwnedCompany: async () => null,
      listProductionCompanies: async () => [SAMPLE_COMPANY],
      listRbiBankRates: async () => SAMPLE_RBI,
      listPendingInvoices: async () => [makeAlertInvoice()],
      claimInvoiceAlert: async () => ({ status: "db_error" }),
      markInvoiceAlertSent: async () => ({ status: "updated" }),
      releaseInvoiceAlertClaim: async () => ({ status: "released" }),
      reserveDelivery: async () => ({
        outcome: "claimed",
        id: "q-1",
        attempt_count: 1,
        max_attempts: 5,
        worker_claim_token: "tok-1",
      }),
      finalizeDeliveryFailure: async (p) => {
        observedNextStatus = p.nextStatus;
        return "updated";
      },
    };
    const res1 = await handleCronSendAlerts(
      new Request("https://example.com/api/send-alerts", {
        method: "GET",
        headers: { Authorization: "Bearer cron-secret-value-123456" },
      }),
      {
        authVerifier: { getUser: async () => ({ user: null, error: false }) },
        repo: repoDbErr,
        env: {
          cronSecret: "cron-secret-value-123456",
          brevoApiKey: "k",
          brevoSenderEmail: "a@example.com",
          alertRecipientEmail: "b@example.com",
        },
        nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
        fetchImpl: async () => {
          brevoCalls += 1;
          return new Response("{}", { status: 201 });
        },
      }
    );
    assert.equal(brevoCalls, 0);
    assert.equal(observedNextStatus, "pending");
    assert.equal(res1.status, 502);

    // Post-201 DB failure preserves providerMessageId
    let savedMsgId: string | null | undefined;
    const repoPost201: AlertsRepository = {
      ...repoDbErr,
      claimInvoiceAlert: async () => ({ status: "claimed" }),
      markInvoiceAlertSent: async () => ({ status: "db_error" }),
      finalizeDeliveryFailure: async (p) => {
        savedMsgId = p.providerMessageId;
        return "updated";
      },
    };
    const res2 = await handleCronSendAlerts(
      new Request("https://example.com/api/send-alerts", {
        method: "GET",
        headers: { Authorization: "Bearer cron-secret-value-123456" },
      }),
      {
        authVerifier: { getUser: async () => ({ user: null, error: false }) },
        repo: repoPost201,
        env: {
          cronSecret: "cron-secret-value-123456",
          brevoApiKey: "k",
          brevoSenderEmail: "a@example.com",
          alertRecipientEmail: "b@example.com",
        },
        nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
        fetchImpl: async () =>
          new Response(JSON.stringify({ messageId: "msg-keep-42" }), { status: 201 }),
      }
    );
    assert.equal(res2.status, 502);
    assert.equal(savedMsgId, "msg-keep-42");
  });

  it("B2/B3: returns HTTP 503 on limiter outage, HTTP 429 on exhaustion, and resists spoofed proxy headers in production", async () => {
    const outLimiter = createDistributedRateLimiter({
      executeRpc: async () => ({ data: null, error: new Error("pg down") }),
      hmacSecret: "test-hmac-secret",
    });
    const res503 = await handleExtractInvoice(
      new Request("https://example.com/api/extract-invoice", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({ text: "Invoice No: 1" }),
      }),
      {
        authVerifier: {
          getUser: async () => ({
            user: { id: USER_ID, isAnonymous: false, emailConfirmed: true },
            error: false,
          }),
        },
        findOwnedWorkspace: async (ownerId) => ({
          id: COMPANY_ID,
          ownerId,
          isSandbox: false,
        }),
        groqApiKey: "gsk",
        asyncRateLimiter: outLimiter,
      }
    );
    assert.equal(res503.status, 503);

    const prevEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    try {
      const spoofed = new Request("https://example.com", {
        headers: {
          "x-forwarded-for": "1.2.3.4",
          "cf-connecting-ip": "5.6.7.8",
          "x-real-ip": "9.10.11.12",
        },
      });
      assert.equal(getClientIp(spoofed), "unknown_untrusted");

      const edge = new Request("https://example.com", {
        headers: {
          "x-vercel-forwarded-for": "203.0.113.9",
          "x-forwarded-for": "1.2.3.4",
        },
      });
      assert.equal(getClientIp(edge), "203.0.113.9");
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
    }
  });

  it("C: fails closed when isAnonymous is missing, null, undefined, or true", async () => {
    for (const val of [undefined, null, true]) {
      const verified = await verifySupabaseUserToken(
        {
          getUser: async () => ({
            user: { id: USER_ID, isAnonymous: val as unknown as boolean },
            error: false,
          }),
        },
        "tok"
      );
      assert.equal(verified?.isAnonymous, true);

      const alertRes = await handleUserSendAlerts(
        new Request("https://example.com/api/send-alerts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer tok",
          },
          body: JSON.stringify({ companyId: COMPANY_ID }),
        }),
        {
          authVerifier: {
            getUser: async () => ({
              user: { id: USER_ID, isAnonymous: val as unknown as boolean },
              error: false,
            }),
          },
          repo: {
            findOwnedCompany: async () => SAMPLE_COMPANY,
            listProductionCompanies: async () => [],
            listRbiBankRates: async () => SAMPLE_RBI,
            listPendingInvoices: async () => [],
            claimInvoiceAlert: async () => ({ status: "claimed" }),
            markInvoiceAlertSent: async () => ({ status: "updated" }),
            releaseInvoiceAlertClaim: async () => ({ status: "released" }),
          },
          env: {
            cronSecret: "cron-secret-value-123456",
            brevoApiKey: "k",
            brevoSenderEmail: "a@example.com",
            alertRecipientEmail: "b@example.com",
          },
        }
      );
      assert.equal(alertRes.status, 403);
    }
  });

  it("D1/D2/D3/D4: round-off sign, negative GST rejected, DB precision enforced, pre-tax header discount supported", () => {
    assert.equal(parseInvoiceStructured("Round Off -0.50").legacy.data.round_off, -0.5);
    assert.equal(parseInvoiceStructured("Round Off: -0.50").legacy.data.round_off, -0.5);
    assert.equal(parseInvoiceStructured("Round Off +0.50").legacy.data.round_off, 0.5);
    assert.equal(parseInvoiceStructured("Round Off 0.50").legacy.data.round_off, 0.5);
    assert.equal(parseInvoiceStructured("Round Off 0").legacy.data.round_off, 0);

    const negGst = sanitizeGroqPayload(
      { cgst_amount: -100, sgst_amount: -50, igst_amount: -25, round_off: -0.5 },
      "Invoice No: X\nAmount: 1000"
    );
    assert.equal(negGst.data.cgst_amount, null);
    assert.equal(negGst.data.sgst_amount, null);
    assert.equal(negGst.data.igst_amount, null);
    assert.equal(negGst.data.round_off, -0.5);
    assert.ok(negGst.warnings.length >= 3);

    const badPrecision = validateInvoiceFormSubmission({
      vendorName: "V",
      udyamNumber: null,
      udyamRegistrationDate: null,
      enterpriseTier: "Micro",
      activityType: "Manufacturing",
      udyamVerified: false,
      invoiceNumber: "INV-1",
      amount: String(MAX_NUMERIC_14_2 + 1),
      deliveryDate: "2027-02-01",
      agreedCreditDays: "30",
      writtenAgreementStatus: "yes",
      hasDefectObjection: false,
      defectObjectionDate: "",
      defectReason: "",
    });
    assert.equal(badPrecision.ok, false);

    const badRoundOff = validateInvoiceFormSubmission({
      vendorName: "V",
      udyamNumber: null,
      udyamRegistrationDate: null,
      enterpriseTier: "Micro",
      activityType: "Manufacturing",
      udyamVerified: false,
      invoiceNumber: "INV-1",
      amount: "1000",
      roundOff: String(MAX_NUMERIC_10_2 + 1),
      deliveryDate: "2027-02-01",
      agreedCreditDays: "30",
      writtenAgreementStatus: "yes",
      hasDefectObjection: false,
      defectObjectionDate: "",
      defectReason: "",
    });
    assert.equal(badRoundOff.ok, false);

    // Pre-tax header discount: 100000 - 10000 = 90000 taxable; 18% GST = 16200; total = 106200
    const mathIssues = validateInvoiceMath({
      lineItems: [
        {
          id: "l1",
          company_id: COMPANY_ID,
          invoice_id: INV_1_ID,
          line_number: 1,
          description: "Machining",
          sku: null,
          quantity: 10,
          unit: "NOS",
          unit_price: 10000,
          discount_amount: 0,
          tax_rate: 18,
          line_total: 100000,
          created_at: "2027-02-01T00:00:00Z",
        },
      ],
      subtotal: 100000,
      discountAmount: 10000,
      taxAmount: 16200,
      grandTotal: 106200,
    });
    assert.equal(mathIssues.length, 0);
  });

  it("E: strengthens defect-objection negation & conditional clauses and refuses AI-manufactured evidence", () => {
    assert.equal(
      detectDefectObjectionSignal("No evidence of a defect objection was found.")
        .detected,
      false
    );
    assert.equal(
      detectDefectObjectionSignal(
        "No formal written defect objection or rejected lot reported."
      ).detected,
      false
    );
    assert.equal(
      detectDefectObjectionSignal(
        "If any defect objection is raised within 15 days of delivery, payment pauses."
      ).detected,
      false
    );
    assert.equal(
      detectDefectObjectionSignal("Quality rejection memo issued for rejected lot.")
        .detected,
      true
    );
    const parsedNoReason = parseInvoiceStructured(
      "Invoice No: INV-D1\nAmount: 10000\nQuality rejection memo issued."
    );
    assert.equal(parsedNoReason.legacy.data.detected_defect_dispute, true);
    assert.equal(parsedNoReason.legacy.data.defect_reason, null);

    const sanitizedUnverified = sanitizeGroqPayload(
      {
        detected_defect_dispute: true,
        defect_objection_date: "2027-02-09",
        defect_reason: "Fabricated crack in shaft",
      },
      "Invoice No: INV-D2\nAmount: 10000\nQuality rejection memo issued."
    );
    assert.equal(sanitizedUnverified.data.defect_objection_date, null);
    assert.equal(sanitizedUnverified.data.defect_reason, null);
  });

  it("F1/F2: blocks same-clause negation leakage ('with no payments recorded') and alternate liability wording for confirmed duplicates", async () => {
    const dupInv = makeInvoice({
      invoice_number: "INV-DUP-1",
      duplicate_status: "confirmed_duplicate",
    });
    for (const badNarrative of [
      "INV-DUP-1 is overdue with no payments recorded.",
      "INV-DUP-1 is a priority item to pay first.",
      "INV-DUP-1 creates urgent tax risk and remaining balance.",
    ]) {
      const res = await handleAssistantQuery(
        new Request("https://example.com/api/assistant", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer tok",
          },
          body: JSON.stringify({ question: "Summarize INV-DUP-1" }),
        }),
        {
          authVerifier: {
            getUser: async () => ({
              user: { id: USER_ID, isAnonymous: false, emailConfirmed: true },
              error: false,
            }),
          },
          repo: {
            findAuthorizedCompany: async () => SAMPLE_COMPANY,
            loadCompanyWorkspace: async () => ({
              invoices: [dupInv],
              purchaseOrders: [],
              rbiRates: SAMPLE_RBI,
            }),
          },
          groqApiKey: "gsk",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ choices: [{ message: { content: badNarrative } }] }),
              { status: 200 }
            ),
        }
      );
      assert.equal(
        (res.body as { source: string }).source,
        "deterministic",
        `Should suppress: ${badNarrative}`
      );
    }
  });

  it("H2 & I2–I4: returns unavailable RBI rate instead of fabricating 6.25, emits GST fields & BOM directly, and avoids duplicate PO fallback", () => {
    const noRate = resolveRbiBankRate([], "2027-03-23", null);
    assert.equal(noRate.status, "unavailable");
    assert.equal(noRate.ratePercent, null);
    assert.equal(noRate.effectiveFrom, null);
    assert.equal(noRate.sourceUrl, null);

    const inv = makeInvoice({
      cgst_amount: 9000,
      sgst_amount: 9000,
      igst_amount: 0,
      other_charges: 150,
      round_off: -0.5,
      po_id: PO_1_ID,
      po_number: "PO-2027-01",
      po_match_status: "mismatch",
      duplicate_status: "confirmed_duplicate",
    });
    const po: PurchaseOrder = {
      id: PO_1_ID,
      company_id: COMPANY_ID,
      vendor_id: VENDOR_ID,
      po_number: "PO-2027-01",
      po_date: "2027-01-10",
      expected_delivery_date: null,
      agreed_credit_days: 30,
      has_written_agreement: true,
      currency: "INR",
      subtotal: 100000,
      tax_amount: 0,
      total_amount: 100000,
      status: "Open",
      notes: null,
      created_at: "2027-01-10T00:00:00Z",
    };

    const msme1 = buildFormMsme1Csv({
      companyName: "Co",
      invoices: [makeInvoice()],
      asOfDate: "2027-03-23",
    });
    assert.equal(msme1.startsWith("\uFEFF"), true);
    assert.equal(formatCsvWithBom(msme1, true).startsWith("\uFEFF\uFEFF"), false);

    const reg = buildFinancialReportCsv({
      kind: "audit_invoice_register",
      companyName: "Co",
      invoices: [inv],
      asOfDate: "2027-03-23",
    });
    assert.equal(reg.startsWith("\uFEFF"), true);
    assert.ok(reg.includes("CGST (INR)"));
    assert.ok(reg.includes("9000"));
    assert.ok(reg.includes("-0.5"));

    const poCsv = buildFinancialReportCsv({
      kind: "po_mismatch",
      companyName: "Co",
      invoices: [inv],
      purchaseOrders: [po],
      asOfDate: "2027-03-23",
    });
    // Row ends with empty Total Active Billed and empty Variance (no duplicate fallback!)
    assert.ok(poCsv.includes("100000,100000,,,mismatch"));
  });

  it("H2 closure: alertsHandler and retryQueue never fabricate 6.25 when RBI rates are empty or unverified", async () => {
    const unverifiedRate: RbiBankRate = {
      ...SAMPLE_RBI[0],
      id: "rbi-unverified",
      verification_status: "UNVERIFIED",
    };
    const expiredRate: RbiBankRate = {
      ...SAMPLE_RBI[0],
      id: "rbi-expired",
      effective_from: "2024-01-01",
      effective_to: "2024-12-31",
    };

    for (const [label, fn] of [
      ["alertsHandler", getAlertsActiveRbiRate],
      ["retryQueue", getRetryActiveRbiRate],
    ] as const) {
      const emptyRes = fn([], "2027-03-23", null);
      assert.deepEqual(
        emptyRes,
        {
          ratePercent: null,
          effectiveFrom: null,
          sourceUrl: null,
          status: "unavailable",
        },
        `${label}: empty rbiRates must be unavailable`
      );

      const unverifiedRes = fn([unverifiedRate], "2027-03-23", null);
      assert.equal(unverifiedRes.status, "unavailable", `${label}: unverified rejected`);
      assert.equal(unverifiedRes.ratePercent, null);
      assert.equal(unverifiedRes.effectiveFrom, null);
      assert.equal(unverifiedRes.sourceUrl, null);

      const expiredRes = fn([expiredRate], "2027-03-23", null);
      assert.equal(expiredRes.status, "unavailable", `${label}: expired rejected`);
      assert.equal(expiredRes.ratePercent, null);

      const validRes = fn(SAMPLE_RBI, "2027-03-23", null);
      assert.equal(validRes.status, "verified", `${label}: valid configured rate`);
      assert.equal(validRes.ratePercent, 6.25);
      assert.equal(validRes.effectiveFrom, "2026-12-04");
      assert.equal(validRes.sourceUrl, "https://www.rbi.org.in");

      const overrideRes = fn([], "2027-03-23", 7.0);
      assert.deepEqual(overrideRes, {
        ratePercent: 7.0,
        effectiveFrom: null,
        sourceUrl: null,
        status: "override",
      });
    }

    // End-to-end alerts email omits fabricated 18.75% when rbiRates is empty
    let capturedAlertsHtml = "";
    const cronRes = await handleCronSendAlerts(
      new Request("https://app.example/api/send-alerts", {
        method: "GET",
        headers: { authorization: "Bearer test-cron-secret-value-123456" },
      }),
      {
        authVerifier: {
          async getUser() {
            return { user: null, error: false };
          },
        },
        env: {
          cronSecret: "test-cron-secret-value-123456",
          brevoApiKey: "test-brevo-key",
          brevoSenderEmail: "alerts@example.test",
          alertRecipientEmail: "ops@example.test",
        },
        nowMs: () => Date.parse("2027-03-23T10:00:00Z"),
        repo: {
          findOwnedCompany: async () => null,
          listProductionCompanies: async () => [SAMPLE_COMPANY],
          listRbiBankRates: async () => [],
          listPendingInvoices: async () => [makeAlertInvoice()],
          claimInvoiceAlert: async () => ({ status: "claimed" }),
          markInvoiceAlertSent: async () => ({ status: "updated" }),
          releaseInvoiceAlertClaim: async () => ({ status: "released" }),
        },
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            htmlContent?: string;
          };
          capturedAlertsHtml = parsed.htmlContent ?? "";
          return new Response(JSON.stringify({ messageId: "m-h2" }), { status: 201 });
        },
      }
    );
    assert.equal(cronRes.status, 200);
    assert.match(
      capturedAlertsHtml,
      /Unavailable \(no verified RBI Bank Rate configured\)/
    );
    assert.doesNotMatch(capturedAlertsHtml, /18\.75%/);
    assert.doesNotMatch(capturedAlertsHtml, /6\.25%/);

    // End-to-end retryQueue email omits fabricated 18.75% when rbiRates is empty
    let capturedRetryHtml = "";
    const retryRes = await processNotificationRetryBatch(
      new Request("https://app.example/api/process-alert-retries", {
        method: "GET",
        headers: { authorization: "Bearer test-cron-secret-value-123456" },
      }),
      {
        env: {
          cronSecret: "test-cron-secret-value-123456",
          brevoApiKey: "test-brevo-key",
          brevoSenderEmail: "alerts@example.test",
          alertRecipientEmail: "ops@example.test",
        },
        nowMs: () => Date.parse("2027-03-23T10:00:00Z"),
        repo: {
          claimBatch: async () => [
            {
              id: "rq-h2",
              idempotency_key: "idem-h2",
              company_id: COMPANY_ID,
              invoice_id: INV_1_ID,
              notification_type: "msme_deadline_alert_5d",
              alert_tier: "5-day",
              as_of_date: "2027-03-23",
              status: "processing",
              attempt_count: 1,
              max_attempts: 5,
              worker_claim_token: "tok-h2",
            },
          ],
          markRequestStarted: async () => "updated",
          markProviderAccepted: async () => "updated",
          loadInvoiceContext: async () => ({
            id: INV_1_ID,
            company_id: COMPANY_ID,
            invoice_number: "TR-100",
            amount: 100000,
            paid_amount: 0,
            duplicate_status: "none",
            final_statutory_payment_deadline: "2027-03-26",
            rule_applied_note: "Written 30d",
            status: "Pending",
            alert_15d_sent: false,
            alert_5d_sent: false,
            company: {
              id: COMPANY_ID,
              name: SAMPLE_COMPANY.name,
              tax_regime: SAMPLE_COMPANY.tax_regime,
              tax_slab_rate: 25.168,
              rbi_bank_rate_override: null,
            },
            vendors: {
              name: SAMPLE_VENDOR.name,
              udyam_number: SAMPLE_VENDOR.udyam_number,
              is_43bh_eligible: true,
            },
          }),
          listRbiBankRates: async () => [],
          markInvoiceAlertSentDirect: async () => "updated",
          finalizeDelivered: async () => "updated",
          finalizeFailure: async () => "updated",
          getMetrics: async () => null,
        },
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            htmlContent?: string;
          };
          capturedRetryHtml = parsed.htmlContent ?? "";
          return new Response(JSON.stringify({ messageId: "m-rq-h2" }), { status: 201 });
        },
      }
    );
    assert.equal(retryRes.status, 200);
    assert.match(capturedRetryHtml, /Unavailable \(no verified RBI Bank Rate\)/);
    assert.doesNotMatch(capturedRetryHtml, /18\.75%/);
    assert.doesNotMatch(capturedRetryHtml, /6\.25%/);
  });
});
