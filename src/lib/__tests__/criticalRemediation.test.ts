import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runLiquidityArbitrage } from "../arbitrage.ts";
import { validateInvoiceMath } from "../discrepancyEngine.ts";
import {
  buildFinancialReportCsv,
  buildFormMsme1Csv,
  formatCsvWithBom,
} from "../exports.ts";
import { sanitizeGroqPayload } from "../extractSanitizer.ts";
import { answerFinancialQuestionDeterministic } from "../financialAssistant.ts";
import { isDateWithinFinancialYear } from "../financialYear.ts";
import { mapExtractedInvoiceToFormState } from "../invoiceFormValidation.ts";
import { getClientIp } from "../rateLimit.ts";
import {
  type AlertInvoiceRow,
  type AlertsRepository,
  handleCronSendAlerts,
} from "../security/alertsHandler.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import { parseJsonBodyWithLimit } from "../security/auth.ts";
import { createDistributedRateLimiter } from "../security/distributedRateLimit.ts";
import { handleExtractInvoice } from "../security/extractHandler.ts";
import type { Company, Invoice, PurchaseOrder, RbiBankRate, Vendor } from "../types.ts";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const VENDOR_ID = "33333333-3333-4333-8333-333333333333";
const INV_1_ID = "44444444-4444-4444-8444-444444444441";
const INV_2_ID = "44444444-4444-4444-8444-444444444442";
const PO_1_ID = "55555555-5555-4555-8555-555555555551";

const SAMPLE_COMPANY: Company = {
  id: COMPANY_ID,
  owner_id: USER_ID,
  is_sandbox: false,
  name: "Remediation Test Co",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 200000,
  rbi_bank_rate_override: null,
  created_at: "2027-01-01T00:00:00Z",
};

const SAMPLE_VENDOR: Vendor = {
  id: VENDOR_ID,
  company_id: COMPANY_ID,
  name: "Alpha Castings Pvt Ltd",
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

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: INV_1_ID,
    company_id: COMPANY_ID,
    vendor_id: VENDOR_ID,
    vendor: SAMPLE_VENDOR,
    invoice_number: "INV-100",
    amount: 500000,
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
    rule_applied_note: "30-day written terms",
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

function makeAlertInvoice(overrides: Partial<AlertInvoiceRow> = {}): AlertInvoiceRow {
  return {
    id: INV_1_ID,
    company_id: COMPANY_ID,
    invoice_number: "INV-100",
    amount: 500000,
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

describe("Final Critical Remediation Regression Suite", () => {
  describe("C-1 / H-1 / H-2: Unified notification lifecycle", () => {
    it("blocks Brevo send when reserveDelivery returns processing, delivery_unknown, delivered, dead_letter, or cancelled", async () => {
      for (const outcome of [
        "processing",
        "pending_backoff",
        "delivery_unknown",
        "delivered",
        "dead_letter",
        "cancelled",
      ]) {
        let brevoCalls = 0;
        const repo: AlertsRepository = {
          findOwnedCompany: async () => null,
          listProductionCompanies: async () => [SAMPLE_COMPANY],
          listRbiBankRates: async () => SAMPLE_RBI,
          listPendingInvoices: async () => [makeAlertInvoice()],
          claimInvoiceAlert: async () => true,
          markInvoiceAlertSent: async () => ({ status: "updated" }),
          releaseInvoiceAlertClaim: async () => ({ status: "released" }),
          reserveDelivery: async () => ({
            outcome,
            id: "q-1",
            attempt_count: 1,
            max_attempts: 5,
            worker_claim_token: null,
          }),
        };
        const res = await handleCronSendAlerts(
          new Request("https://example.com/api/send-alerts?asOfDate=2027-03-23", {
            method: "GET",
            headers: { Authorization: "Bearer cron-secret-value-123456" },
          }),
          {
            authVerifier: { getUser: async () => ({ user: null, error: false }) },
            repo,
            env: {
              cronSecret: "cron-secret-value-123456",
              brevoApiKey: "brevo-key",
              brevoSenderEmail: "alerts@example.com",
              alertRecipientEmail: "ops@example.com",
            },
            nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
            fetchImpl: async () => {
              brevoCalls += 1;
              return new Response(JSON.stringify({ messageId: "m-1" }), { status: 201 });
            },
          }
        );
        assert.equal(res.status, 200);
        assert.equal(brevoCalls, 0, `Brevo must NOT be called when outcome=${outcome}`);
      }
    });

    it("fails closed (never calls Brevo) when queue reservation throws", async () => {
      let brevoCalls = 0;
      const repo: AlertsRepository = {
        findOwnedCompany: async () => null,
        listProductionCompanies: async () => [SAMPLE_COMPANY],
        listRbiBankRates: async () => SAMPLE_RBI,
        listPendingInvoices: async () => [makeAlertInvoice()],
        claimInvoiceAlert: async () => true,
        markInvoiceAlertSent: async () => ({ status: "updated" }),
        releaseInvoiceAlertClaim: async () => ({ status: "released" }),
        reserveDelivery: async () => {
          throw new Error("DB down");
        },
      };
      const res = await handleCronSendAlerts(
        new Request("https://example.com/api/send-alerts?asOfDate=2027-03-23", {
          method: "GET",
          headers: { Authorization: "Bearer cron-secret-value-123456" },
        }),
        {
          authVerifier: { getUser: async () => ({ user: null, error: false }) },
          repo,
          env: {
            cronSecret: "cron-secret-value-123456",
            brevoApiKey: "brevo-key",
            brevoSenderEmail: "alerts@example.com",
            alertRecipientEmail: "ops@example.com",
          },
          nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
          fetchImpl: async () => {
            brevoCalls += 1;
            return new Response("{}", { status: 201 });
          },
        }
      );
      assert.equal(brevoCalls, 0);
      assert.equal(res.status, 502);
    });

    it("stamps markRequestStarted BEFORE Brevo, calls markProviderAccepted after 201, and transitions post-201 DB failure to delivery_unknown without resending", async () => {
      const trace: string[] = [];
      let brevoCalls = 0;
      let finalStatus: string | null = null;
      const repo: AlertsRepository = {
        findOwnedCompany: async () => null,
        listProductionCompanies: async () => [SAMPLE_COMPANY],
        listRbiBankRates: async () => SAMPLE_RBI,
        listPendingInvoices: async () => [makeAlertInvoice()],
        claimInvoiceAlert: async () => true,
        markInvoiceAlertSent: async () => ({ status: "db_error" }),
        releaseInvoiceAlertClaim: async () => {
          trace.push("release_called");
          return { status: "released" };
        },
        reserveDelivery: async () => {
          trace.push("reserve");
          return {
            outcome: "claimed",
            id: "q-1",
            attempt_count: 1,
            max_attempts: 5,
            worker_claim_token: "tok-1",
          };
        },
        markRequestStarted: async () => {
          trace.push("started");
          return "updated";
        },
        markProviderAccepted: async () => {
          trace.push("accepted");
          return "updated";
        },
        finalizeDeliveryFailure: async (p) => {
          trace.push(`fail:${p.nextStatus}`);
          finalStatus = p.nextStatus;
          return "updated";
        },
      };
      const res = await handleCronSendAlerts(
        new Request("https://example.com/api/send-alerts?asOfDate=2027-03-23", {
          method: "GET",
          headers: { Authorization: "Bearer cron-secret-value-123456" },
        }),
        {
          authVerifier: { getUser: async () => ({ user: null, error: false }) },
          repo,
          env: {
            cronSecret: "cron-secret-value-123456",
            brevoApiKey: "brevo-key",
            brevoSenderEmail: "alerts@example.com",
            alertRecipientEmail: "ops@example.com",
          },
          nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
          fetchImpl: async () => {
            trace.push("brevo");
            brevoCalls += 1;
            return new Response(JSON.stringify({ messageId: "msg-201" }), {
              status: 201,
            });
          },
        }
      );
      assert.equal(brevoCalls, 1);
      assert.equal(finalStatus, "delivery_unknown");
      assert.ok(trace.indexOf("started") < trace.indexOf("brevo"));
      assert.ok(trace.indexOf("brevo") < trace.indexOf("accepted"));
      assert.ok(!trace.includes("release_called"));
      assert.equal(res.status, 502);
    });
  });

  describe("C-2 & H-5 & Low #18-#20: GST extraction, defect guard, discrepancy math", () => {
    it("extracts GST component fields and blocks unverified AI defect objection claims (H-5)", () => {
      const sampleText = `TAX INVOICE
Supplier: Alpha Castings Pvt Ltd
Invoice No: INV-2027-900
Delivery Date: 2027-02-14
Subtotal: ₹1,00,000
CGST: ₹9,000
SGST: ₹9,000
Other Charges: ₹500
Round Off: -0.50
Grand Total: ₹1,18,499.50`;
      const sanitized = sanitizeGroqPayload(
        {
          detected_defect_dispute: true,
          defect_objection_date: "2027-02-15",
          defect_reason: "Fabricated by LLM",
          cgst_amount: 9000,
          sgst_amount: 9000,
          other_charges: 500,
          round_off: -0.5,
        },
        sampleText
      );
      assert.equal(sanitized.data.detected_defect_dispute, false);
      assert.equal(sanitized.data.defect_objection_date, null);
      assert.equal(sanitized.data.cgst_amount, 9000);
      assert.equal(sanitized.data.sgst_amount, 9000);
      assert.equal(sanitized.data.other_charges, 500);
      assert.equal(sanitized.data.round_off, -0.5);
      const mapped = mapExtractedInvoiceToFormState(sanitized.data);
      assert.equal(mapped.hasDefectObjection, false);
    });

    it("reconciles subtotal + CGST + SGST + other_charges + round_off cleanly and flags invalid grandTotal", () => {
      const clean = validateInvoiceMath({
        subtotal: 100000,
        cgstAmount: 9000,
        sgstAmount: 9000,
        otherCharges: 500,
        roundOff: -0.5,
        grandTotal: 118499.5,
      });
      assert.equal(clean.length, 0);

      const invalidTotal = validateInvoiceMath({ grandTotal: 0 });
      assert.ok(invalidTotal.some((d) => d.category === "math_error"));
    });
  });

  describe("H-3: Anonymous user enforcement", () => {
    it("rejects anonymous users with 403 on /api/extract-invoice and serves deterministic-only on /api/assistant", async () => {
      let groqCalls = 0;
      const extractRes = await handleExtractInvoice(
        new Request("https://example.com/api/extract-invoice", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer valid-anon-token",
          },
          body: JSON.stringify({ text: "Invoice No: INV-1\nAmount: 1000" }),
        }),
        {
          authVerifier: {
            getUser: async () => ({
              user: { id: USER_ID, isAnonymous: true },
              error: false,
            }),
          },
          findOwnedWorkspace: async (ownerId) => ({
            id: COMPANY_ID,
            ownerId,
            isSandbox: false,
          }),
          groqApiKey: "gsk_test",
          fetchImpl: async () => {
            groqCalls += 1;
            return new Response("{}", { status: 200 });
          },
        }
      );
      assert.equal(extractRes.status, 403);
      assert.equal(groqCalls, 0);

      const assistRes = await handleAssistantQuery(
        new Request("https://example.com/api/assistant", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer valid-anon-token",
          },
          body: JSON.stringify({ question: "Show overdue invoices" }),
        }),
        {
          authVerifier: {
            getUser: async () => ({
              user: { id: USER_ID, isAnonymous: true },
              error: false,
            }),
          },
          repo: {
            findAuthorizedCompany: async () => ({ ...SAMPLE_COMPANY, is_sandbox: true }),
            loadCompanyWorkspace: async () => ({
              invoices: [makeInvoice()],
              purchaseOrders: [],
              rbiRates: SAMPLE_RBI,
            }),
          },
          groqApiKey: "gsk_test",
          fetchImpl: async () => {
            groqCalls += 1;
            return new Response("{}", { status: 200 });
          },
        }
      );
      assert.equal(assistRes.status, 200);
      assert.equal((assistRes.body as { source: string }).source, "deterministic");
      assert.equal(groqCalls, 0);
    });
  });

  describe("H-4 & M-5: Distributed rate limiter, IP parsing, and streaming body cap", () => {
    it("fails closed when distributed rate-limit RPC errors and prefers trusted proxy headers", async () => {
      const limiter = createDistributedRateLimiter({
        executeRpc: async () => ({ data: null, error: new Error("timeout") }),
      });
      const res = await limiter({
        key: "extract:1.2.3.4",
        maxRequests: 5,
        windowMs: 60_000,
      });
      assert.equal(res.allowed, false);
      assert.ok(res.retryAfterSeconds > 0);

      const req = new Request("https://example.com", {
        headers: {
          "x-vercel-forwarded-for": "203.0.113.7, 10.0.0.1",
          "x-forwarded-for": "spoofed-value",
        },
      });
      assert.equal(getClientIp(req), "203.0.113.7");
      const badReq = new Request("https://example.com", {
        headers: { "x-vercel-forwarded-for": "not-an-ip;drop" },
      });
      assert.equal(getClientIp(badReq), "local");
    });

    it("rejects oversized streaming body without Content-Length and invalid Content-Type", async () => {
      const badCt = await parseJsonBodyWithLimit(
        new Request("https://example.com", {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: '{"a":1}',
        }),
        1024,
        { requireContentType: true }
      );
      assert.equal(badCt.ok, false);
      if (!badCt.ok) assert.equal(badCt.status, 400);

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"text":"' + "x".repeat(2000)));
          controller.close();
        },
      });
      const oversized = await parseJsonBodyWithLimit(
        new Request("https://example.com", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: stream,
          duplex: "half",
        } as RequestInit),
        512,
        { requireContentType: true }
      );
      assert.equal(oversized.ok, false);
      if (!oversized.ok) assert.equal(oversized.status, 413);
    });
  });

  describe("H-6 & H-7 & M-8: Copilot multi-intent, duplicate guard, token boundaries", () => {
    it("emits ALL named-entity intents and never routes duplicate queries to invoice_lookup", () => {
      const inv = makeInvoice({
        invoice_number: "INV-100",
        po_match_status: "mismatch",
        payments: [
          {
            id: "pay-1",
            company_id: COMPANY_ID,
            invoice_id: INV_1_ID,
            payment_date: "2027-02-20",
            amount: 100000,
            payment_mode: "NEFT",
            reference_number: "REF-1",
            status: "Confirmed",
            notes: null,
            created_at: "2027-02-20T00:00:00Z",
          },
        ],
      });
      const multi = answerFinancialQuestionDeterministic({
        question: "Show payment history and PO mismatch for INV-100",
        company: SAMPLE_COMPANY,
        invoices: [inv],
        purchaseOrders: [],
        rbiRates: SAMPLE_RBI,
        asOfDate: "2027-03-23",
      });
      assert.ok(multi.matchedIntents.includes("invoice_lookup"));
      assert.ok(multi.matchedIntents.includes("payment_history"));
      assert.ok(multi.matchedIntents.includes("po_mismatch"));

      const dupCheck = answerFinancialQuestionDeterministic({
        question: "Is INV-100 a duplicate?",
        company: SAMPLE_COMPANY,
        invoices: [inv],
        purchaseOrders: [],
        rbiRates: SAMPLE_RBI,
        asOfDate: "2027-03-23",
      });
      assert.deepEqual(dupCheck.matchedIntents, ["duplicate_review"]);

      // M-8 token boundary: "INV-1" must NOT match "INV-100"
      const invShort = makeInvoice({ id: INV_2_ID, invoice_number: "INV-1" });
      const boundary = answerFinancialQuestionDeterministic({
        question: "What is status of INV-100?",
        company: SAMPLE_COMPANY,
        invoices: [inv, invShort],
        purchaseOrders: [],
        rbiRates: SAMPLE_RBI,
        asOfDate: "2027-03-23",
      });
      assert.ok(boundary.answer.includes("INV-100"));
      assert.ok(!boundary.answer.includes("Invoice INV-1 "));
    });

    it("suppresses currency-free active status claims for confirmed duplicates (H-6)", async () => {
      const dupInv = makeInvoice({
        id: INV_2_ID,
        invoice_number: "INV-DUP-9",
        duplicate_status: "confirmed_duplicate",
      });
      const res = await handleAssistantQuery(
        new Request("https://example.com/api/assistant", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer valid-non-anon",
          },
          body: JSON.stringify({ question: "Summarize INV-DUP-9" }),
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
              invoices: [makeInvoice(), dupInv],
              purchaseOrders: [],
              rbiRates: SAMPLE_RBI,
            }),
          },
          groqApiKey: "gsk_test",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: "INV-DUP-9 is overdue and has an outstanding balance.",
                    },
                  },
                ],
              }),
              { status: 200 }
            ),
        }
      );
      assert.equal(res.status, 200);
      assert.equal((res.body as { source: string }).source, "deterministic");
    });
  });

  describe("H-9 & M-10: Exact unfundedPrincipal, FY mismatch, and CSV exports", () => {
    it("computes exact unfundedPrincipal even when taxSlabRate is 0 and detects FY mismatch", () => {
      const summary = runLiquidityArbitrage({
        invoices: [makeInvoice({ amount: 500000 })],
        availableCashBudget: 0,
        taxSlabRate: 0,
        taxRegime: "ITA_2025_37_2_G",
        rbiRates: SAMPLE_RBI,
        rbiOverrideRate: null,
        asOfDate: "2027-03-23",
      });
      assert.equal(summary.unfundedPrincipal, 500000);
      assert.equal(isDateWithinFinancialYear("2027-03-23", "ITA_2025_37_2_G"), true);
      assert.equal(isDateWithinFinancialYear("2026-03-23", "ITA_2025_37_2_G"), false);
    });

    it("includes Invoice UUIDs, explicit Paid Date labels, duplicate-only vendors, multi-invoice PO variance, and BOM control", () => {
      const po: PurchaseOrder = {
        id: PO_1_ID,
        company_id: COMPANY_ID,
        vendor_id: VENDOR_ID,
        po_number: "PO-2027-01",
        po_date: "2027-01-15",
        expected_delivery_date: null,
        agreed_credit_days: 30,
        has_written_agreement: true,
        currency: "INR",
        subtotal: 400000,
        tax_amount: 0,
        total_amount: 400000,
        status: "Open",
        notes: null,
        created_at: "2027-01-15T00:00:00Z",
      };
      const inv1 = makeInvoice({
        id: INV_1_ID,
        invoice_number: "INV-P1",
        amount: 250000,
        po_id: PO_1_ID,
        po_number: "PO-2027-01",
        po_match_status: "mismatch",
        status: "Paid",
        paid_date: null,
      });
      const inv2 = makeInvoice({
        id: INV_2_ID,
        invoice_number: "INV-P2",
        amount: 250000,
        po_id: PO_1_ID,
        po_number: "PO-2027-01",
        po_match_status: "mismatch",
        status: "Pending",
      });
      const dupVendor: Vendor = {
        ...SAMPLE_VENDOR,
        id: "66666666-6666-4666-8666-666666666666",
        name: "Dup Only Vendor",
      };
      const msme1 = buildFormMsme1Csv({
        companyName: "Test Co",
        invoices: [inv1],
        asOfDate: "2027-03-23",
      });
      assert.ok(msme1.includes("Invoice UUID"));
      assert.ok(msme1.includes(INV_1_ID));

      const paidCsv = buildFinancialReportCsv({
        kind: "paid_invoices",
        companyName: "Test Co",
        invoices: [inv1],
        asOfDate: "2027-03-23",
      });
      assert.ok(paidCsv.includes("Date not recorded"));

      const poCsv = buildFinancialReportCsv({
        kind: "po_mismatch",
        companyName: "Test Co",
        invoices: [inv1, inv2],
        purchaseOrders: [po],
        asOfDate: "2027-03-23",
      });
      assert.ok(poCsv.includes("500000"));
      assert.ok(poCsv.includes("100000"));

      const vendorCsv = buildFinancialReportCsv({
        kind: "vendor_summary",
        companyName: "Test Co",
        invoices: [
          makeInvoice({
            vendor_id: dupVendor.id,
            vendor: dupVendor,
            duplicate_status: "confirmed_duplicate",
          }),
        ],
        vendors: [dupVendor],
        asOfDate: "2027-03-23",
      });
      assert.ok(vendorCsv.includes("Dup Only Vendor"));

      assert.equal(formatCsvWithBom("a,b", true).startsWith("\uFEFF"), true);
      assert.equal(formatCsvWithBom("a,b", false).startsWith("\uFEFF"), false);
    });
  });
});
