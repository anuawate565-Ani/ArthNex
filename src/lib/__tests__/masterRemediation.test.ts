import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateInvoiceMath } from "../discrepancyEngine.ts";
import { buildForm3CdClause22AuditNote, buildFormMsme1Csv } from "../exports.ts";
import { parseStrictBoolean, sanitizeGroqPayload } from "../extractSanitizer.ts";
import {
  answerFinancialQuestionDeterministic,
  buildStructuredCopilotContext,
} from "../financialAssistant.ts";
import { getFinancialYearForDate, getFinancialYearForRegime } from "../financialYear.ts";
import { derivePurchaseOrderLifecycleStatus } from "../poMatching.ts";
import { detectDefectObjectionSignal } from "../ruleParser.ts";
import {
  type AlertsHandlerDeps,
  handleUserSendAlerts,
  MAX_ALERTS_BODY_BYTES,
} from "../security/alertsHandler.ts";
import { parseJsonBodyWithLimit } from "../security/auth.ts";
import { resetRateLimitStore } from "../rateLimit.ts";
import type {
  Company,
  Invoice,
  InvoiceLineItem,
  PurchaseOrder,
  RbiBankRate,
  Vendor,
} from "../types.ts";

const TEST_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const TEST_USER_ID = "22222222-2222-4222-8222-222222222222";
const TEST_VENDOR_A = "33333333-3333-4333-8333-333333333331";
const TEST_VENDOR_B = "33333333-3333-4333-8333-333333333332";

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: TEST_COMPANY_ID,
    owner_id: TEST_USER_ID,
    is_sandbox: false,
    name: "Sahyadri Auto Components Pvt. Ltd.",
    available_cash_budget: 1300000,
    tax_slab_rate: 25.168,
    tax_regime: "ITA_2025_37_2_G",
    rbi_bank_rate_override: 6.25,
    created_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeVendor(overrides: Partial<Vendor> = {}): Vendor {
  return {
    id: TEST_VENDOR_A,
    company_id: TEST_COMPANY_ID,
    name: "Apex Precision Tools",
    udyam_number: "UDYAM-MH-26-0048291",
    udyam_format_valid: true,
    udyam_registration_date: "2021-04-12",
    enterprise_tier: "Micro",
    activity_type: "Manufacturing",
    supplier_eligibility_status: "Eligible",
    eligibility_reason: null,
    eligibility_source: "Portal Check",
    eligibility_verified_at: "2027-02-01T00:00:00Z",
    is_43bh_eligible: true,
    created_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "44444444-4444-4444-8444-444444444441",
    company_id: TEST_COMPANY_ID,
    vendor_id: TEST_VENDOR_A,
    invoice_number: "APX-2027-0118",
    amount: 1200000,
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
    rule_applied_note: "Contractual Credit (45d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-10T00:00:00Z",
    vendor: makeVendor(),
    ...overrides,
  };
}

function makeLine(overrides: Partial<InvoiceLineItem> = {}): InvoiceLineItem {
  return {
    id: "li-1",
    company_id: TEST_COMPANY_ID,
    invoice_id: "44444444-4444-4444-8444-444444444441",
    line_number: 1,
    description: "CNC Machined Shaft",
    sku: "SHF-01",
    quantity: 10,
    unit: "NOS",
    unit_price: 1000,
    discount_amount: 0,
    tax_rate: 18,
    line_total: 10000,
    created_at: "2027-02-10T00:00:00Z",
    ...overrides,
  };
}

const RBI_RATES: RbiBankRate[] = [
  {
    id: "rbi-1",
    rate_percent: 6.25,
    effective_from: "2026-01-01",
    effective_to: null,
    source_url: "https://example.test/rbi",
    verified_at: "2026-01-01T00:00:00Z",
    verification_status: "VERIFIED",
  },
];

describe("Phase 2 — Request Body Limits & Content-Type Validation", () => {
  it("rejects non-JSON Content-Type with 400", async () => {
    const req = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ ok: true }),
    });
    const res = await parseJsonBodyWithLimit(req, 1024);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 400);
      assert.equal(res.reason, "content_type");
    }
  });

  it("rejects oversized body via Content-Length and actual UTF-8 byte length with 413", async () => {
    const reqDeclared = new Request("https://example.test/api/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "5000",
      },
      body: JSON.stringify({ a: "1" }),
    });
    const r1 = await parseJsonBodyWithLimit(reqDeclared, 100);
    assert.equal(r1.ok, false);
    if (!r1.ok) {
      assert.equal(r1.status, 413);
      assert.equal(r1.reason, "too_large");
    }

    const multibyte = JSON.stringify({ text: "₹".repeat(40) }); // 120+ UTF-8 bytes
    const reqActual = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: multibyte,
    });
    const r2 = await parseJsonBodyWithLimit(reqActual, 100);
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.equal(r2.status, 413);
      assert.equal(r2.reason, "too_large");
    }
  });

  it("rejects malformed JSON and array bodies with 400, accepts valid objects", async () => {
    const badJson = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    const rBad = await parseJsonBodyWithLimit(badJson, 1024);
    assert.equal(rBad.ok, false);
    if (!rBad.ok) assert.equal(rBad.status, 400);

    const arrReq = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([1, 2, 3]),
    });
    const rArr = await parseJsonBodyWithLimit(arrReq, 1024);
    assert.equal(rArr.ok, false);
    if (!rArr.ok) assert.equal(rArr.status, 400);

    const okReq = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companyId: TEST_COMPANY_ID }),
    });
    const rOk = await parseJsonBodyWithLimit(okReq, 1024);
    assert.equal(rOk.ok, true);
    if (rOk.ok) assert.equal(rOk.data.companyId, TEST_COMPANY_ID);
  });

  it("enforces MAX_ALERTS_BODY_BYTES (413) in handleUserSendAlerts", async () => {
    resetRateLimitStore();
    const deps: AlertsHandlerDeps = {
      authVerifier: {
        async getUser() {
          return {
            user: { id: TEST_USER_ID, isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        },
      },
      repo: {
        async findOwnedCompany() {
          return {
            id: TEST_COMPANY_ID,
            owner_id: TEST_USER_ID,
            is_sandbox: false,
            name: "Test Co",
            tax_regime: "ITA_2025_37_2_G",
            tax_slab_rate: 25.168,
            rbi_bank_rate_override: 6.25,
          };
        },
        async listProductionCompanies() {
          return [];
        },
        async listRbiBankRates() {
          return RBI_RATES;
        },
        async listPendingInvoices() {
          return [];
        },
        async claimInvoiceAlert() {
          return false;
        },
        async markInvoiceAlertSent() {
          return { status: "updated" };
        },
        async releaseInvoiceAlertClaim() {
          return { status: "released" };
        },
      },
      env: {
        brevoApiKey: "test-key",
        brevoSenderEmail: "sender@example.test",
        alertRecipientEmail: "recipient@example.test",
      },
    };
    const bigBody = JSON.stringify({
      companyId: TEST_COMPANY_ID,
      padding: "x".repeat(MAX_ALERTS_BODY_BYTES + 256),
    });
    const req = new Request("https://example.test/api/send-alerts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-token",
        Origin: "https://example.test",
      },
      body: bigBody,
    });
    const res = await handleUserSendAlerts(req, deps);
    assert.equal(res.status, 413);
  });
});

describe("Phase 4 — Alert Failure Categorization & Retryability", () => {
  function buildAlertDeps(fetchImpl: typeof fetch): AlertsHandlerDeps {
    return {
      authVerifier: {
        async getUser() {
          return {
            user: { id: TEST_USER_ID, isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        },
      },
      repo: {
        async findOwnedCompany() {
          return {
            id: TEST_COMPANY_ID,
            owner_id: TEST_USER_ID,
            is_sandbox: false,
            name: "Test Co",
            tax_regime: "ITA_2025_37_2_G",
            tax_slab_rate: 25.168,
            rbi_bank_rate_override: 6.25,
          };
        },
        async listProductionCompanies() {
          return [];
        },
        async listRbiBankRates() {
          return RBI_RATES;
        },
        async listPendingInvoices() {
          return [
            {
              id: "inv-alert-1",
              company_id: TEST_COMPANY_ID,
              invoice_number: "ALRT-001",
              amount: 500000,
              final_statutory_payment_deadline: "2027-03-26",
              rule_applied_note: "45d cap",
              status: "Pending",
              alert_15d_sent: false,
              alert_15d_claimed_at: null,
              alert_5d_sent: false,
              alert_5d_claimed_at: null,
              vendors: {
                name: "Apex Precision Tools",
                udyam_number: "UDYAM-MH-26-0048291",
                is_43bh_eligible: true,
              },
            },
          ];
        },
        async claimInvoiceAlert() {
          return true;
        },
        async markInvoiceAlertSent() {
          return { status: "updated" };
        },
        async releaseInvoiceAlertClaim() {
          return { status: "released" };
        },
      },
      env: {
        brevoApiKey: "test-key",
        brevoSenderEmail: "sender@example.test",
        alertRecipientEmail: "recipient@example.test",
      },
      fetchImpl,
      nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
      sleepMs: async () => {},
      logger: { info() {}, warn() {}, error() {} },
    };
  }

  function makeAlertReq() {
    return new Request("https://example.test/api/send-alerts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-token",
        Origin: "https://example.test",
      },
      body: JSON.stringify({ companyId: TEST_COMPANY_ID, asOfDate: "2027-03-23" }),
    });
  }

  it("classifies AbortError timeout as non-retryable provider_timeout (quarantined as delivery_unknown per M-02)", async () => {
    resetRateLimitStore();
    const res = await handleUserSendAlerts(
      makeAlertReq(),
      buildAlertDeps(async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      })
    );
    assert.equal(res.status, 502);
    const failed = (res.body.failed as Array<Record<string, unknown>>)[0];
    assert.equal(failed.failureCategory, "provider_timeout");
    assert.equal(failed.retryable, false);
  });

  it("classifies 401/400 as non-retryable provider_rejected_4xx and 429/503 as retryable", async () => {
    resetRateLimitStore();
    const r401 = await handleUserSendAlerts(
      makeAlertReq(),
      buildAlertDeps(async () => new Response("bad key", { status: 401 }))
    );
    assert.equal(r401.status, 502);
    const f401 = (r401.body.failed as Array<Record<string, unknown>>)[0];
    assert.equal(f401.failureCategory, "provider_rejected_4xx");
    assert.equal(f401.retryable, false);
    assert.equal(f401.httpStatus, 401);

    resetRateLimitStore();
    const r429 = await handleUserSendAlerts(
      makeAlertReq(),
      buildAlertDeps(async () => new Response("rate limited", { status: 429 }))
    );
    const f429 = (r429.body.failed as Array<Record<string, unknown>>)[0];
    assert.equal(f429.failureCategory, "provider_rate_limited");
    assert.equal(f429.retryable, true);
    assert.equal(f429.httpStatus, 429);

    resetRateLimitStore();
    const r503 = await handleUserSendAlerts(
      makeAlertReq(),
      buildAlertDeps(async () => new Response("down", { status: 503 }))
    );
    const f503 = (r503.body.failed as Array<Record<string, unknown>>)[0];
    assert.equal(f503.failureCategory, "provider_unavailable_5xx");
    assert.equal(f503.retryable, true);
    assert.equal(f503.httpStatus, 503);
  });
});

describe("Phase 5 — Defect Objection Negation & Paise-Safe GST Math", () => {
  it("handles defect-objection negation and strict booleans (BUG-12)", () => {
    assert.equal(detectDefectObjectionSignal("No defect objection.").detected, false);
    assert.equal(
      detectDefectObjectionSignal("No defect objection.").explicitlyNegated,
      true
    );
    assert.equal(
      detectDefectObjectionSignal("Defect objection: No.").explicitlyNegated,
      true
    );
    assert.equal(
      detectDefectObjectionSignal("Written objection has not been submitted.")
        .explicitlyNegated,
      true
    );
    assert.equal(
      detectDefectObjectionSignal("Defect objection raised on 12/02/2027.").detected,
      true
    );
    assert.equal(
      detectDefectObjectionSignal("Written objection submitted.").detected,
      true
    );

    assert.equal(parseStrictBoolean("no"), false);
    assert.equal(parseStrictBoolean("false"), false);
    assert.equal(parseStrictBoolean("yes"), true);
    assert.equal(parseStrictBoolean("maybe"), null);

    // Groq hallucinating true must NOT override explicit negation in source text
    const resNegated = sanitizeGroqPayload(
      {
        vendor_name: "Apex Tools",
        invoice_number: "INV-1",
        amount: 50000,
        delivery_date: "2027-02-10",
        detected_defect_dispute: true,
      },
      "Invoice INV-1\nAmount: 50,000\nNo defect objection."
    );
    assert.equal(resNegated.data.detected_defect_dispute, false);
    assert.ok(resNegated.warnings.some((w) => /explicitly negates/i.test(w)));

    // String "no" must NOT coerce to true
    const resStrNo = sanitizeGroqPayload(
      {
        vendor_name: "Apex Tools",
        invoice_number: "INV-2",
        amount: 50000,
        delivery_date: "2027-02-10",
        detected_defect_dispute: "no",
      },
      "Invoice INV-2\nAmount: 50,000"
    );
    assert.equal(resStrNo.data.detected_defect_dispute, false);
  });

  it("reconciles tax-exclusive lines + header GST (CGST+SGST / IGST) without false positives (BUG-13)", () => {
    const exclusiveLine = makeLine({
      quantity: 10,
      unit_price: 1000,
      tax_rate: 18,
      line_total: 10000,
    });
    const issuesExcl = validateInvoiceMath({
      lineItems: [exclusiveLine],
      subtotal: 10000,
      cgstAmount: 900,
      sgstAmount: 900,
      taxAmount: 1800,
      grandTotal: 11800,
    });
    assert.equal(issuesExcl.length, 0);

    const inclusiveLine = makeLine({
      quantity: 10,
      unit_price: 1000,
      tax_rate: 18,
      line_total: 11800,
    });
    const issuesIncl = validateInvoiceMath({
      lineItems: [inclusiveLine],
      subtotal: 10000,
      igstAmount: 1800,
      taxAmount: 1800,
      grandTotal: 11800,
    });
    assert.equal(issuesIncl.length, 0);

    const issuesRoundOff = validateInvoiceMath({
      lineItems: [exclusiveLine],
      subtotal: 10000,
      taxAmount: 1800,
      otherCharges: 150.4,
      roundOff: -0.4,
      discountAmount: 50,
      grandTotal: 11900,
    });
    assert.equal(issuesRoundOff.length, 0);

    // Real GST component mismatch IS flagged
    const issuesBadGst = validateInvoiceMath({
      lineItems: [exclusiveLine],
      subtotal: 10000,
      cgstAmount: 900,
      sgstAmount: 500,
      taxAmount: 1800,
      grandTotal: 11800,
    });
    assert.ok(issuesBadGst.some((i) => i.category === "tax_mismatch"));
  });
});

describe("Phase 6 — AI Financial Copilot Intents & Grounding Context", () => {
  const company = makeCompany();
  const invA = makeInvoice({
    id: "inv-a",
    invoice_number: "APX-2027-0118",
    amount: 1200000,
    vendor_id: TEST_VENDOR_A,
    vendor: makeVendor({ id: TEST_VENDOR_A, name: "Apex Precision Tools" }),
    payments: [
      {
        id: "pay-1",
        company_id: TEST_COMPANY_ID,
        invoice_id: "inv-a",
        payment_date: "2027-03-01",
        amount: 200000,
        payment_mode: "NEFT",
        reference_number: "UTR-111",
        status: "Confirmed",
        notes: null,
        created_at: "2027-03-01T00:00:00Z",
      },
    ],
    po_match_status: "mismatch",
    discrepancies: [
      {
        id: "disc-1",
        company_id: TEST_COMPANY_ID,
        invoice_id: "inv-a",
        category: "po_mismatch",
        severity: "high",
        title: "PO rate variance",
        explanation: "Unit rate exceeds PO",
        expected_value: "1000",
        actual_value: "1200",
        status: "open",
        resolved_at: null,
        created_at: "2027-02-11T00:00:00Z",
      },
    ],
  });
  const invB = makeInvoice({
    id: "inv-b",
    invoice_number: "KAV-2027-0402",
    amount: 650000,
    vendor_id: TEST_VENDOR_B,
    vendor: makeVendor({ id: TEST_VENDOR_B, name: "Kaveri Industrial Packaging" }),
    final_statutory_payment_deadline: "2027-03-10",
  });
  const invDup = makeInvoice({
    id: "inv-dup",
    invoice_number: "APX-DUP-99",
    amount: 500000,
    duplicate_status: "confirmed_duplicate",
  });
  const pos: PurchaseOrder[] = [];
  const allInvoices = [invA, invB, invDup];

  it("routes targeted intents cleanly with accurate duplicate exclusion", () => {
    const ask = (question: string) =>
      answerFinancialQuestionDeterministic({
        question,
        company,
        invoices: allInvoices,
        purchaseOrders: pos,
        rbiRates: RBI_RATES,
        asOfDate: "2027-03-23",
      });

    assert.equal(ask("Tell me about invoice APX-2027-0118").intent, "invoice_lookup");
    assert.equal(
      ask("Compare APX-2027-0118 and KAV-2027-0402").intent,
      "invoice_comparison"
    );
    assert.equal(ask("Status of Apex Precision Tools").intent, "vendor_lookup");
    assert.equal(ask("Show vendor summary breakdown").intent, "vendor_summary");
    assert.equal(ask("Compare Apex and Kaveri").intent, "vendor_comparison");
    assert.equal(ask("Show payment history").intent, "payment_history");
    assert.equal(ask("Any PO mismatch?").intent, "po_mismatch");
    assert.equal(ask("List open discrepancies").intent, "discrepancy");
    assert.equal(ask("Which invoices are overdue?").intent, "overdue");
    assert.equal(ask("What is my tax shield exposure?").intent, "tax_shield");
    assert.equal(ask("Show duplicate review queue").intent, "duplicate_review");
    assert.equal(ask("Give me my portfolio summary").intent, "portfolio");

    const ctx = buildStructuredCopilotContext({
      company,
      invoices: allInvoices,
      purchaseOrders: pos,
      rbiRates: RBI_RATES,
      asOfDate: "2027-03-23",
    });
    assert.equal(ctx.activeInvoices.length, 2);
    assert.equal(ctx.duplicateInvoices.length, 1);
    assert.equal(ctx.portfolio.totalBilled, 1850000);
  });
});

describe("Phase 7 & 8 — Financial Year, Dynamic PO Status & Compliance Exports", () => {
  it("maps tax regimes and ISO dates to authoritative FY boundaries (BUG-08)", () => {
    const fy61 = getFinancialYearForRegime("ITA_1961_43BH");
    assert.equal(fy61.fyEnd, "2026-03-31");
    assert.equal(fy61.defaultAsOfDate, "2026-03-23");

    const fy25 = getFinancialYearForRegime("ITA_2025_37_2_G");
    assert.equal(fy25.fyEnd, "2027-03-31");
    assert.equal(fy25.defaultAsOfDate, "2027-03-23");

    assert.equal(getFinancialYearForDate("2027-03-31").label, "FY 2026–27");
    assert.equal(getFinancialYearForDate("2027-04-01").label, "FY 2027–28");
  });

  it("derives PO lifecycle status dynamically from billed active invoices (BUG-17)", () => {
    const basePo = { status: "Open" as const, total_amount: 100000 };
    assert.equal(
      derivePurchaseOrderLifecycleStatus({
        po: { status: "Cancelled", total_amount: 100000 },
        linkedActiveCount: 0,
        billedTotal: 0,
        hasMismatch: false,
      }),
      "Cancelled"
    );
    assert.equal(
      derivePurchaseOrderLifecycleStatus({
        po: basePo,
        linkedActiveCount: 0,
        billedTotal: 0,
        hasMismatch: false,
      }),
      "Open"
    );
    assert.equal(
      derivePurchaseOrderLifecycleStatus({
        po: basePo,
        linkedActiveCount: 1,
        billedTotal: 100000,
        hasMismatch: true,
      }),
      "Variance Review"
    );
    assert.equal(
      derivePurchaseOrderLifecycleStatus({
        po: basePo,
        linkedActiveCount: 1,
        billedTotal: 40000,
        hasMismatch: false,
      }),
      "Partially Billed"
    );
    assert.equal(
      derivePurchaseOrderLifecycleStatus({
        po: basePo,
        linkedActiveCount: 1,
        billedTotal: 100000,
        hasMismatch: false,
      }),
      "Fully Billed"
    );
  });

  it("includes missing official-template notice in Form MSME-1 draft and disclaimer in Form 3CD note (BUG-20)", () => {
    const msme1 = buildFormMsme1Csv({
      companyName: "Test Co",
      invoices: [makeInvoice()],
      asOfDate: "2027-03-23",
    });
    assert.match(msme1, /Missing Official-Template Fields/i);
    assert.match(msme1, /Supplier PAN/i);

    const note = buildForm3CdClause22AuditNote({
      company: makeCompany(),
      invoice: makeInvoice(),
      allocation: undefined,
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });
    assert.match(note, /NOT AN OFFICIAL FORM 3CD FILING/);
  });
});
