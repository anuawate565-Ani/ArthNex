import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runLiquidityArbitrage } from "../arbitrage.ts";
import { detectVendorPriceAnomalies } from "../discrepancyEngine.ts";
import {
  buildFinancialReportCsv,
  buildForm3CdClause22AuditNote,
  buildFormMsme1Csv,
} from "../exports.ts";
import { answerFinancialQuestionDeterministic } from "../financialAssistant.ts";
import {
  assertInvoiceFinancialMutationAllowed,
  DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG,
  findScopedPurchaseOrderForInvoice,
  getDuplicateDisplayLabel,
  isActionablePayable,
  isActiveFinancialInvoice,
  isConfirmedDuplicate,
  isInDuplicateReviewQueue,
  isInvoiceLinkedToPoScoped,
  isSameCompanyAndVendor,
  isSuspectedDuplicate,
  resolveCompanyVendorDeterministic,
} from "../invoicePolicy.ts";
import { getInvoiceStatusPill } from "../invoiceStatus.ts";
import {
  computeInvoiceBalance,
  computeInvoiceDisplayBalances,
  computePortfolioCashSummary,
  isActiveOverdueInvoice,
} from "../paymentLedger.ts";
import {
  matchInvoiceToPurchaseOrder,
  suggestPurchaseOrderForInvoice,
} from "../poMatching.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import { resetRateLimitStore } from "../rateLimit.ts";
import type { Company, Invoice, PurchaseOrder, RbiBankRate, Vendor } from "../types.ts";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const AS_OF = "2027-03-23";

function makeVendor(overrides: Partial<Vendor> = {}): Vendor {
  return {
    id: "v-dpg",
    company_id: COMPANY_A,
    name: "Deccan Precision Gears",
    udyam_number: "UDYAM-MH-26-0055129",
    udyam_format_valid: true,
    udyam_registration_date: "2021-04-12",
    enterprise_tier: "Small",
    activity_type: "Manufacturing",
    supplier_eligibility_status: "Eligible",
    eligibility_reason: null,
    eligibility_source: "Portal",
    eligibility_verified_at: "2027-02-01T00:00:00Z",
    is_43bh_eligible: true,
    created_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "0b130424-8840-4b30-9b01-582872778af9",
    company_id: COMPANY_A,
    vendor_id: "v-dpg",
    invoice_number: "DPG-2027-0412",
    amount: 500000,
    paid_amount: 0,
    delivery_date: "2027-02-01",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2027-02-01",
    acceptance_date: "2027-02-01",
    statutory_appointed_day: "2027-02-17",
    has_written_agreement: true,
    agreed_credit_days: 45,
    final_statutory_payment_deadline: "2027-03-18",
    interest_commencement_date: "2027-03-19",
    rule_applied_note: "Contractual Credit (45d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-01T00:00:00Z",
    duplicate_status: "none",
    vendor: makeVendor(),
    ...overrides,
  };
}

function makePo(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  return {
    id: "po-apex-101",
    company_id: COMPANY_A,
    vendor_id: "v-apex",
    po_number: "PO-2027-0101",
    po_date: "2027-01-15",
    expected_delivery_date: "2027-02-01",
    agreed_credit_days: 45,
    has_written_agreement: true,
    currency: "INR",
    subtotal: 1016949.15,
    tax_amount: 183050.85,
    total_amount: 1200000,
    status: "Open",
    notes: null,
    created_at: "2027-01-15T00:00:00Z",
    vendor: makeVendor({ id: "v-apex", name: "Apex Precision Tools" }),
    ...overrides,
  };
}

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

const COMP_A: Company = {
  id: COMPANY_A,
  owner_id: "user-a",
  is_sandbox: false,
  name: "Synthetic Test Co",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 600000,
  rbi_bank_rate_override: null,
  created_at: "2027-01-01T00:00:00Z",
};

describe("Phase 1 — Duplicate Policy & Financial Integrity (Tests 1–13)", () => {
  it("handles canonical duplicate helpers for active, suspected, confirmed, null, and undefined statuses", () => {
    const active = makeInvoice({ duplicate_status: "none" });
    const legacyUndef = makeInvoice({ id: "leg-1", duplicate_status: undefined });
    const distinct = makeInvoice({
      id: "dist-1",
      duplicate_status: "confirmed_distinct",
    });
    const suspected = makeInvoice({ id: "susp-1", duplicate_status: "suspected" });
    const confirmed = makeInvoice({
      id: "dup-1",
      duplicate_status: "confirmed_duplicate",
    });

    assert.equal(isConfirmedDuplicate(null), false);
    assert.equal(isConfirmedDuplicate(undefined), false);
    assert.equal(isConfirmedDuplicate(legacyUndef), false);
    assert.equal(isConfirmedDuplicate(distinct), false);
    assert.equal(isConfirmedDuplicate(suspected), false);
    assert.equal(isConfirmedDuplicate(confirmed), true);

    assert.equal(isSuspectedDuplicate(suspected), true);
    assert.equal(isSuspectedDuplicate(confirmed), false);

    assert.equal(isActiveFinancialInvoice(active), true);
    assert.equal(isActiveFinancialInvoice(legacyUndef), true);
    assert.equal(isActiveFinancialInvoice(distinct), true);
    assert.equal(isActiveFinancialInvoice(suspected), true);
    assert.equal(isActiveFinancialInvoice(confirmed), false);

    assert.equal(isActionablePayable(active), true);
    assert.equal(isActionablePayable(suspected), true);
    assert.equal(isActionablePayable(confirmed), false);
    assert.equal(isActionablePayable(makeInvoice({ status: "Paid" })), false);
    assert.equal(isActionablePayable(makeInvoice({ status: "Disputed" })), false);

    assert.equal(getDuplicateDisplayLabel("confirmed_duplicate"), "CONFIRMED DUPLICATE");
    assert.equal(getDuplicateDisplayLabel("suspected"), "SUSPECTED DUPLICATE");
    assert.equal(getInvoiceStatusPill(confirmed, AS_OF).label, "CONFIRMED DUPLICATE");
  });

  it("excludes confirmed duplicates from totals, overdue, Pay Now, Unfunded Risk, and tax exposure while keeping historical payments intact", () => {
    const origDpg = makeInvoice({
      id: "inv-orig-a",
      amount: 500000,
      duplicate_status: "none",
    });
    const dupDpg = makeInvoice({
      id: "inv-dup-b",
      amount: 500320,
      paid_amount: 60000,
      duplicate_status: "confirmed_duplicate",
      duplicate_of_invoice_id: origDpg.id,
      payments: [
        {
          id: "pay-conf-1",
          company_id: COMPANY_A,
          invoice_id: "inv-dup-b",
          payment_date: "2027-02-15",
          amount: 60000,
          payment_mode: "NEFT",
          reference_number: "HIST-CONF-60K",
          status: "Confirmed",
          notes: "Historical payment",
          created_at: "2027-02-15T00:00:00Z",
        },
        {
          id: "pay-rev-1",
          company_id: COMPANY_A,
          invoice_id: "inv-dup-b",
          payment_date: "2027-02-16",
          amount: 60000,
          payment_mode: "NEFT",
          reference_number: "HIST-REV-60K",
          status: "Reversed",
          notes: "Reversed duplicate payment",
          created_at: "2027-02-16T00:00:00Z",
        },
      ],
    });
    const suspectedInv = makeInvoice({
      id: "inv-susp-c",
      invoice_number: "SUSP-99",
      amount: 200000,
      duplicate_status: "suspected",
      final_statutory_payment_deadline: "2027-03-30",
    });

    // Historical payment records on confirmed duplicate remain auditable via computeInvoiceBalance
    const dupBal = computeInvoiceBalance(dupDpg, dupDpg.payments);
    assert.equal(dupBal.confirmedPaid, 60000);
    assert.equal(dupBal.totalAmount, 500320);

    // Overdue helper excludes confirmed duplicate
    assert.equal(isActiveOverdueInvoice(origDpg, AS_OF), true);
    assert.equal(isActiveOverdueInvoice(dupDpg, AS_OF), false);

    // Portfolio summary includes active + suspected (700k), excludes confirmed duplicate (500,320)
    const portfolio = computePortfolioCashSummary({
      invoices: [origDpg, dupDpg, suspectedInv],
      asOfDate: AS_OF,
    });
    assert.equal(portfolio.totalBilled, 700000);
    assert.equal(portfolio.totalConfirmedPaid, 0);
    assert.equal(portfolio.totalOutstanding, 700000);
    assert.equal(portfolio.overdueCount, 1);
    assert.equal(portfolio.overdueAmount, 500000);

    // Tax Optimizer: confirmed duplicate gets Duplicate category, 0 tax impact, not Pay Now / Unfunded Risk
    const optTight = runLiquidityArbitrage({
      invoices: [origDpg, dupDpg, suspectedInv],
      availableCashBudget: 100000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: RATES,
      rbiOverrideRate: null,
      asOfDate: AS_OF,
    });
    assert.equal(optTight.totalPayables, 700000);
    assert.equal(optTight.allocations[dupDpg.id]?.category, "Duplicate");
    assert.equal(optTight.allocations[dupDpg.id]?.funded, false);
    assert.equal(optTight.allocations[dupDpg.id]?.estimatedTaxImpact, 0);
    assert.equal(optTight.allocations[dupDpg.id]?.interest.totalEstimatedInterest, 0);
    assert.equal(optTight.unfundedTaxExposure, Math.round(700000 * 0.25168 * 100) / 100);

    // Sufficient cash funds origDpg + suspectedInv, still never funds dupDpg
    const optFull = runLiquidityArbitrage({
      invoices: [origDpg, dupDpg, suspectedInv],
      availableCashBudget: 2000000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: RATES,
      rbiOverrideRate: null,
      asOfDate: AS_OF,
    });
    assert.equal(optFull.allocations[origDpg.id]?.category, "Pay Now");
    assert.equal(optFull.allocations[dupDpg.id]?.category, "Duplicate");
    assert.equal(optFull.cashAllocated, 700000);

    // Mutation guards block new payment, settlement, and defect objections on confirmed duplicate
    for (const label of [
      "Record payment",
      "Mark invoice settled",
      "Log defect objection",
    ]) {
      assert.throws(
        () => assertInvoiceFinancialMutationAllowed(dupDpg, label),
        new RegExp(DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG.replace(/[—]/g, "."))
      );
      assert.doesNotThrow(() => assertInvoiceFinancialMutationAllowed(origDpg, label));
    }

    // Price anomaly baseline ignores confirmed duplicates
    const anomalyRes = detectVendorPriceAnomalies({
      invoice: { id: "new-inv", vendor_id: "v-dpg" },
      lineItems: [
        {
          id: "l-new",
          company_id: COMPANY_A,
          invoice_id: "new-inv",
          line_number: 1,
          description: "Gear",
          sku: "G-1",
          quantity: 1,
          unit: "NOS",
          unit_price: 100,
          discount_amount: 0,
          tax_rate: 0,
          line_total: 100,
          created_at: "2027-03-01T00:00:00Z",
        },
      ],
      historicalInvoices: [
        makeInvoice({
          id: "dup-hist",
          duplicate_status: "confirmed_duplicate",
          line_items: [
            {
              id: "l-dup",
              company_id: COMPANY_A,
              invoice_id: "dup-hist",
              line_number: 1,
              description: "Gear",
              sku: "G-1",
              quantity: 1,
              unit: "NOS",
              unit_price: 10,
              discount_amount: 0,
              tax_rate: 0,
              line_total: 10,
              created_at: "2027-02-01T00:00:00Z",
            },
          ],
        }),
      ],
    });
    assert.equal(anomalyRes.length, 0);
  });

  it("keeps confirmed duplicates out of Copilot structured facts & vendor attribution while surfacing review status", async () => {
    resetRateLimitStore();
    const orig = makeInvoice({
      id: "inv-orig-a",
      amount: 500000,
      duplicate_status: "none",
    });
    const dup = makeInvoice({
      id: "inv-dup-b",
      invoice_number: "DPG-DUP-0412",
      amount: 500320,
      paid_amount: 60000,
      duplicate_status: "confirmed_duplicate",
    });

    const det = answerFinancialQuestionDeterministic({
      question: "Show overdue balances and duplicates",
      company: COMP_A,
      invoices: [orig, dup],
      purchaseOrders: [],
      rbiRates: RATES,
      asOfDate: AS_OF,
    });
    assert.equal(det.facts.totalInvoices, 1);
    assert.equal(det.facts.totalBilled, 500000);
    assert.equal(det.facts.totalPaid, 0);
    assert.equal(det.facts.totalOutstanding, 500000);
    assert.equal(det.facts.duplicateFlaggedCount, 1);
    assert.match(det.answer, /CONFIRMED DUPLICATE/);
    assert.match(det.answer, /excluded from active payable/i);

    // LLM falsely attributing inflated vendor total (including duplicate) must be suppressed
    const aiRes = await handleAssistantQuery(
      new Request("https://app.arthnex.test/api/assistant", {
        method: "POST",
        headers: {
          host: "app.arthnex.test",
          origin: "https://app.arthnex.test",
          authorization: "Bearer tok-a",
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.55",
        },
        body: JSON.stringify({
          companyId: COMPANY_A,
          question: "Summary?",
          asOfDate: AS_OF,
        }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          },
        },
        repo: {
          async findAuthorizedCompany() {
            return COMP_A;
          },
          async loadCompanyWorkspace() {
            return { invoices: [orig, dup], purchaseOrders: [], rbiRates: RATES };
          },
        },
        groqApiKey: "fake-key",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: { content: "Deccan Precision Gears has 500320 outstanding." },
                },
              ],
            }),
            { status: 200 }
          ),
      }
    );
    assert.equal(aiRes.body.source, "deterministic");
  });
});

describe("Phase 1 — Cross-Vendor PO Integrity & Scoped Matching (Tests 14–20)", () => {
  it("enforces same-company and same-vendor ownership strictly and never matches by po_number alone", () => {
    const apexPo = makePo({
      id: "po-apex",
      company_id: COMPANY_A,
      vendor_id: "v-apex",
      po_number: "PO-2027-0101",
    });
    const foreignApexPo = makePo({
      id: "po-b",
      company_id: COMPANY_B,
      vendor_id: "v-apex",
      po_number: "PO-2027-0101",
    });
    const dpgPo = makePo({
      id: "po-dpg",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_number: "PO-2027-0999",
      total_amount: 500000,
      vendor: makeVendor({ id: "v-dpg", name: "Deccan Precision Gears" }),
    });

    const dpgInv = makeInvoice({
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: null,
      po_number: "PO-2027-0101",
    });

    // Matching po_number on wrong vendor or wrong company must NEVER link
    assert.equal(isSameCompanyAndVendor(dpgInv, apexPo), false);
    assert.equal(isSameCompanyAndVendor(dpgInv, foreignApexPo), false);
    assert.equal(isSameCompanyAndVendor(dpgInv, dpgPo), true);

    assert.equal(
      findScopedPurchaseOrderForInvoice(dpgInv, [apexPo, foreignApexPo]),
      null
    );
    assert.equal(
      suggestPurchaseOrderForInvoice(
        {
          company_id: COMPANY_A,
          vendor_id: "v-dpg",
          po_number: "PO-2027-0101",
          amount: 1200000,
        },
        [apexPo, foreignApexPo]
      ),
      null
    );

    // Same-company same-vendor succeeds
    const validLinked = makeInvoice({
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: dpgPo.id,
      po_number: dpgPo.po_number,
    });
    assert.equal(
      findScopedPurchaseOrderForInvoice(validLinked, [apexPo, dpgPo])?.id,
      dpgPo.id
    );
    assert.equal(isInvoiceLinkedToPoScoped(validLinked, dpgPo), true);
    assert.equal(isInvoiceLinkedToPoScoped(validLinked, apexPo), false);

    // matchInvoiceToPurchaseOrder scores 0 / mismatch for cross-vendor & cross-company
    const xvMatch = matchInvoiceToPurchaseOrder({
      invoice: dpgInv,
      purchaseOrder: apexPo,
    });
    assert.equal(xvMatch.status, "mismatch");
    assert.equal(xvMatch.score, 0);
    assert.ok(xvMatch.findings.some((f) => f.code === "vendor_mismatch"));

    const xcMatch = matchInvoiceToPurchaseOrder({
      invoice: makeInvoice({
        company_id: COMPANY_A,
        vendor_id: "v-apex",
        po_number: "PO-2027-0101",
      }),
      purchaseOrder: foreignApexPo,
    });
    assert.equal(xcMatch.status, "mismatch");
    assert.equal(xcMatch.score, 0);
    assert.ok(xcMatch.findings.some((f) => f.code === "company_mismatch"));

    // Confirmed duplicate linked to PO is excluded from active PO billed total set
    const dupLinked = makeInvoice({
      id: "dup-po",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: dpgPo.id,
      po_number: dpgPo.po_number,
      duplicate_status: "confirmed_duplicate",
    });
    const activeScopedForPo = [validLinked, dupLinked].filter(
      (i) => isActiveFinancialInvoice(i) && isInvoiceLinkedToPoScoped(i, dpgPo)
    );
    assert.equal(activeScopedForPo.length, 1);
    assert.equal(activeScopedForPo[0]?.id, validLinked.id);
  });
});

describe("Phase 1 — Reports & CSV Export Consistency (Tests 21–26)", () => {
  it("separates active financial exports from full audit exports, preserves UUIDs/discrepancies/payments, and flags cross-vendor PO mismatches", () => {
    const apexPo = makePo({
      id: "po-apex",
      company_id: COMPANY_A,
      vendor_id: "v-apex",
      po_number: "PO-2027-0101",
      total_amount: 1200000,
    });
    const orig = makeInvoice({
      id: "uuid-orig-001",
      invoice_number: "DPG-SAME-01",
      amount: 500000,
      duplicate_status: "none",
    });
    const distinctSameNum = makeInvoice({
      id: "uuid-distinct-002",
      invoice_number: "DPG-SAME-01",
      amount: 150000,
      duplicate_status: "confirmed_distinct",
    });
    const dupWithBadPo = makeInvoice({
      id: "uuid-dup-003",
      invoice_number: "DPG-DUP-01",
      amount: 500320,
      paid_amount: 60000,
      po_id: apexPo.id,
      po_number: apexPo.po_number,
      po_match_status: "mismatch",
      duplicate_status: "confirmed_duplicate",
      duplicate_of_invoice_id: orig.id,
      discrepancies: [
        {
          id: "d-1",
          company_id: COMPANY_A,
          invoice_id: "uuid-dup-003",
          category: "duplicate_invoice",
          severity: "high",
          title: "Duplicate invoice",
          explanation: "Confirmed duplicate",
          expected_value: "500000",
          actual_value: "500320",
          status: "open",
          created_at: "2027-02-02T00:00:00Z",
          resolved_at: null,
        },
      ],
      payments: [
        {
          id: "p-1",
          company_id: COMPANY_A,
          invoice_id: "uuid-dup-003",
          payment_date: "2027-02-15",
          amount: 60000,
          payment_mode: "NEFT",
          reference_number: "CONF-60K",
          status: "Confirmed",
          notes: null,
          created_at: "2027-02-15T00:00:00Z",
        },
        {
          id: "p-2",
          company_id: COMPANY_A,
          invoice_id: "uuid-dup-003",
          payment_date: "2027-02-16",
          amount: 60000,
          payment_mode: "NEFT",
          reference_number: "REV-60K",
          status: "Reversed",
          notes: null,
          created_at: "2027-02-16T00:00:00Z",
        },
      ],
    });

    const all = [orig, distinctSameNum, dupWithBadPo];

    // Active register keeps BOTH distinct invoices with identical invoice numbers via UUID, excludes confirmed duplicate
    const activeReg = buildFinancialReportCsv({
      kind: "invoice_register",
      companyName: "Test Co",
      invoices: all,
      purchaseOrders: [apexPo],
      asOfDate: AS_OF,
    });
    assert.match(activeReg, /uuid-orig-001/);
    assert.match(activeReg, /uuid-distinct-002/);
    assert.doesNotMatch(activeReg, /uuid-dup-003/);

    // Full audit register keeps ALL 3 rows and labels CONFIRMED DUPLICATE with Active Payable = No
    const auditReg = buildFinancialReportCsv({
      kind: "audit_invoice_register",
      companyName: "Test Co",
      invoices: all,
      purchaseOrders: [apexPo],
      asOfDate: AS_OF,
    });
    assert.match(auditReg, /uuid-orig-001/);
    assert.match(auditReg, /uuid-distinct-002/);
    assert.match(auditReg, /uuid-dup-003.*CONFIRMED DUPLICATE,No/);

    // Active exports exclude confirmed duplicate
    const msme1 = buildFormMsme1Csv({
      companyName: "Test Co",
      invoices: all,
      asOfDate: AS_OF,
    });
    assert.doesNotMatch(msme1, /DPG-DUP-01/);
    for (const kind of [
      "outstanding_payables",
      "overdue_invoices",
      "vendor_summary",
    ] as const) {
      const csv = buildFinancialReportCsv({
        kind,
        companyName: "Test Co",
        invoices: all,
        asOfDate: AS_OF,
      });
      assert.doesNotMatch(csv, /500320/, `${kind} leaked confirmed duplicate amount`);
    }

    // Payment history preserves Confirmed & Reversed payments with Invoice UUID and Duplicate Status
    const payCsv = buildFinancialReportCsv({
      kind: "payment_history",
      companyName: "Test Co",
      invoices: all,
      asOfDate: AS_OF,
    });
    assert.match(payCsv, /uuid-dup-003.*CONFIRMED DUPLICATE.*CONF-60K,Confirmed/);
    assert.match(payCsv, /uuid-dup-003.*CONFIRMED DUPLICATE.*REV-60K,Reversed/);

    // Discrepancy report preserves discrepancies attached to confirmed duplicates
    const discCsv = buildFinancialReportCsv({
      kind: "discrepancy_report",
      companyName: "Test Co",
      invoices: all,
      asOfDate: AS_OF,
    });
    assert.match(discCsv, /uuid-dup-003.*CONFIRMED DUPLICATE.*duplicate_invoice/);

    // PO mismatch report preserves findings & flags VENDOR MISMATCH without pulling Apex PO amount
    const poCsv = buildFinancialReportCsv({
      kind: "po_mismatch",
      companyName: "Test Co",
      invoices: all,
      purchaseOrders: [apexPo],
      asOfDate: AS_OF,
    });
    assert.match(
      poCsv,
      /uuid-dup-003.*CONFIRMED DUPLICATE.*PO-2027-0101,VENDOR MISMATCH,,500320,,,mismatch/
    );
    assert.doesNotMatch(poCsv, /1200000/);

    // Form 3CD note labels confirmed duplicate clearly
    const note = buildForm3CdClause22AuditNote({
      company: COMP_A,
      invoice: dupWithBadPo,
      allocation: undefined,
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: AS_OF,
    });
    assert.match(note, /Duplicate Status\s*:\s*CONFIRMED DUPLICATE/);
  });
});

describe("Phase 1 Final Remediation — F-05, F-08, F-09, F-10 Regressions", () => {
  it("(F-05) resolves vendors deterministically within company scope and refuses ambiguous or name-only PO auto-match", () => {
    const vAlpha = makeVendor({
      id: "v-alpha",
      company_id: COMPANY_A,
      name: "Alpha Tools",
      udyam_number: "UDYAM-MH-26-0000001",
      created_at: "2027-01-01T00:00:00Z",
    });
    const vAlphaDup = makeVendor({
      id: "v-alpha-2",
      company_id: COMPANY_A,
      name: "Alpha Tools",
      udyam_number: "UDYAM-MH-26-0000002",
      created_at: "2027-01-02T00:00:00Z",
    });
    const vForeign = makeVendor({
      id: "v-foreign",
      company_id: COMPANY_B,
      name: "Unique Foreign",
      udyam_number: "UDYAM-MH-26-0000009",
    });
    const poAlpha = makePo({
      id: "po-alpha",
      company_id: COMPANY_A,
      vendor_id: vAlpha.id,
      po_number: "PO-ALPHA-01",
      vendor: vAlpha,
    });

    // Never match across company
    assert.equal(
      resolveCompanyVendorDeterministic({
        companyId: COMPANY_A,
        vendorName: "Unique Foreign",
        udyamNumber: "UDYAM-MH-26-0000009",
        vendors: [vAlpha, vForeign],
      }).status,
      "unmatched"
    );

    // Unique match within company succeeds
    const uniqueRes = resolveCompanyVendorDeterministic({
      companyId: COMPANY_A,
      vendorName: "Alpha Tools",
      udyamNumber: "UDYAM-MH-26-0000001",
      vendors: [vAlpha, vForeign],
    });
    assert.equal(uniqueRes.status, "matched");
    assert.equal(uniqueRes.vendor?.id, vAlpha.id);

    // Ambiguous match returns ambiguous (ordered deterministically by created_at ASC, id ASC)
    const ambRes = resolveCompanyVendorDeterministic({
      companyId: COMPANY_A,
      vendorName: "Alpha Tools",
      vendors: [vAlphaDup, vAlpha],
    });
    assert.equal(ambRes.status, "ambiguous");
    assert.equal(ambRes.vendor, null);
    assert.equal(ambRes.matches[0]?.id, vAlpha.id);

    // Missing vendor_id with vendorName must NEVER auto-match PO
    assert.equal(
      suggestPurchaseOrderForInvoice(
        {
          company_id: COMPANY_A,
          vendor_id: "",
          vendorName: "Alpha Tools",
          po_number: "PO-ALPHA-01",
          amount: 1200000,
        },
        [poAlpha]
      ),
      null
    );
  });

  it("(F-08) includes ONLY suspected and confirmed_duplicate in duplicate review queue", () => {
    const cases: Array<{ status: Invoice["duplicate_status"]; expected: boolean }> = [
      { status: "suspected", expected: true },
      { status: "confirmed_duplicate", expected: true },
      { status: "confirmed_distinct", expected: false },
      { status: "none", expected: false },
      { status: undefined, expected: false },
    ];
    for (const c of cases) {
      assert.equal(
        isInDuplicateReviewQueue(makeInvoice({ duplicate_status: c.status })),
        c.expected,
        `status=${String(c.status)}`
      );
    }

    const dupCsv = buildFinancialReportCsv({
      kind: "duplicate_invoices",
      companyName: "Test Co",
      invoices: [
        makeInvoice({
          id: "i-susp",
          invoice_number: "INV-SUSP",
          duplicate_status: "suspected",
        }),
        makeInvoice({
          id: "i-conf",
          invoice_number: "INV-CONF",
          duplicate_status: "confirmed_duplicate",
        }),
        makeInvoice({
          id: "i-dist",
          invoice_number: "INV-DIST",
          duplicate_status: "confirmed_distinct",
        }),
        makeInvoice({
          id: "i-none",
          invoice_number: "INV-NONE",
          duplicate_status: "none",
        }),
      ],
      asOfDate: AS_OF,
    });
    assert.match(dupCsv, /INV-SUSP/);
    assert.match(dupCsv, /INV-CONF/);
    assert.doesNotMatch(dupCsv, /INV-DIST/);
    assert.doesNotMatch(dupCsv, /INV-NONE/);

    const det = answerFinancialQuestionDeterministic({
      question: "List duplicates",
      company: COMP_A,
      invoices: [
        makeInvoice({
          id: "i-dist",
          invoice_number: "INV-DIST",
          duplicate_status: "confirmed_distinct",
        }),
        makeInvoice({
          id: "i-susp",
          invoice_number: "INV-SUSP",
          duplicate_status: "suspected",
        }),
      ],
      purchaseOrders: [],
      rbiRates: RATES,
      asOfDate: AS_OF,
    });
    assert.equal(det.facts.duplicateFlaggedCount, 1);
  });

  it("(F-09) flags unlinked cross-vendor PO number in po_mismatch CSV without leaking PO amount", () => {
    const apexPo = makePo({
      id: "po-apex",
      company_id: COMPANY_A,
      vendor_id: "v-apex",
      po_number: "PO-2027-0101",
      total_amount: 1200000,
    });
    const foreignPo = makePo({
      id: "po-foreign",
      company_id: COMPANY_B,
      vendor_id: "v-other",
      po_number: "PO-FOREIGN-99",
      total_amount: 999000,
    });
    const unlinkedCrossVendor = makeInvoice({
      id: "inv-unlinked-xv",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: null,
      po_number: "PO-2027-0101",
      po_match_status: "unmatched",
      amount: 500000,
    });
    const unlinkedForeignCompany = makeInvoice({
      id: "inv-unlinked-xc",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: null,
      po_number: "PO-FOREIGN-99",
      po_match_status: "unmatched",
      amount: 400000,
    });

    const poCsv = buildFinancialReportCsv({
      kind: "po_mismatch",
      companyName: "Test Co",
      invoices: [unlinkedCrossVendor, unlinkedForeignCompany],
      purchaseOrders: [apexPo, foreignPo],
      asOfDate: AS_OF,
    });
    assert.match(
      poCsv,
      /inv-unlinked-xv.*PO-2027-0101,UNLINKED CROSS-VENDOR PO NUMBER,,500000,,,mismatch/
    );
    assert.doesNotMatch(poCsv, /1200000/);
    assert.doesNotMatch(poCsv, /inv-unlinked-xc/);
  });

  it("(F-10) separates Copilot duplicate review context from active financial facts without suppressing legitimate review answers", async () => {
    resetRateLimitStore();
    const orig = makeInvoice({
      id: "inv-orig-a",
      invoice_number: "DPG-2027-0412",
      amount: 500000,
      duplicate_status: "none",
    });
    const dup = makeInvoice({
      id: "inv-dup-b",
      invoice_number: "DPG-2027-0999",
      amount: 500320,
      paid_amount: 60000,
      duplicate_status: "confirmed_duplicate",
      duplicate_of_invoice_id: orig.id,
    });

    let sentPayloadText = "";
    const reviewRes = await handleAssistantQuery(
      new Request("https://app.arthnex.test/api/assistant", {
        method: "POST",
        headers: {
          host: "app.arthnex.test",
          origin: "https://app.arthnex.test",
          authorization: "Bearer tok-a",
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.88",
        },
        body: JSON.stringify({
          companyId: COMPANY_A,
          question: "Which invoices are duplicates?",
          asOfDate: AS_OF,
        }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          },
        },
        repo: {
          async findAuthorizedCompany() {
            return COMP_A;
          },
          async loadCompanyWorkspace() {
            return { invoices: [orig, dup], purchaseOrders: [], rbiRates: RATES };
          },
        },
        groqApiKey: "fake-key",
        fetchImpl: async (_url, init) => {
          sentPayloadText = String(init?.body ?? "");
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      "DPG-2027-0999 is flagged as a confirmed duplicate and excluded from active totals.",
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      }
    );

    // Payload separates active_invoices from duplicate_review_invoices and strips monetary amounts from duplicate review
    assert.match(sentPayloadText, /active_invoices/);
    assert.match(sentPayloadText, /duplicate_review_invoices/);
    assert.doesNotMatch(sentPayloadText, /500320/);

    // Legitimate duplicate-review narrative referencing invoice number passes cleanly!
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.body.source, "groq_narrative");

    // Narrative trying to report the confirmed duplicate's monetary amount is suppressed!
    const badRes = await handleAssistantQuery(
      new Request("https://app.arthnex.test/api/assistant", {
        method: "POST",
        headers: {
          host: "app.arthnex.test",
          origin: "https://app.arthnex.test",
          authorization: "Bearer tok-a",
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.89",
        },
        body: JSON.stringify({
          companyId: COMPANY_A,
          question: "Total duplicate amount?",
          asOfDate: AS_OF,
        }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          },
        },
        repo: {
          async findAuthorizedCompany() {
            return COMP_A;
          },
          async loadCompanyWorkspace() {
            return { invoices: [orig, dup], purchaseOrders: [], rbiRates: RATES };
          },
        },
        groqApiKey: "fake-key",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "DPG-2027-0999 has ₹500320 outstanding.",
                  },
                },
              ],
            }),
            { status: 200 }
          ),
      }
    );
    assert.equal(badRes.body.source, "deterministic");
  });

  it("(L-03, L-04, L-05) separates duplicate display balances, avoids false cross-vendor PO flag when scoped PO exists, and orders timestamps chronologically", () => {
    // L-03: Confirmed duplicate reports principal, historical paid, historical balance, and 0 eligible outstanding
    const dupInv = makeInvoice({
      id: "l03-dup",
      invoice_number: "DPG-DUP-L03",
      amount: 500320,
      paid_amount: 60000,
      duplicate_status: "confirmed_duplicate",
      status: "Pending",
      payments: [
        {
          id: "p-hist",
          company_id: COMPANY_A,
          invoice_id: "l03-dup",
          payment_date: "2027-02-15",
          amount: 60000,
          payment_mode: "NEFT",
          reference_number: "HIST-L03",
          status: "Confirmed",
          notes: null,
          created_at: "2027-02-15T00:00:00Z",
        },
      ],
    });
    const dupDisp = computeInvoiceDisplayBalances(dupInv, dupInv.payments);
    assert.equal(dupDisp.totalAmount, 500320);
    assert.equal(dupDisp.confirmedPaid, 60000);
    assert.equal(dupDisp.historicalBalance, 440320);
    assert.equal(dupDisp.eligibleOutstandingAmount, 0);
    assert.equal(dupDisp.isConfirmedDuplicate, true);

    const activeInv = makeInvoice({
      id: "l03-act",
      invoice_number: "DPG-ACT-L03",
      amount: 500000,
      paid_amount: 100000,
      duplicate_status: "none",
      status: "Pending",
    });
    const actDisp = computeInvoiceDisplayBalances(activeInv);
    assert.equal(actDisp.historicalBalance, 400000);
    assert.equal(actDisp.eligibleOutstandingAmount, 400000);
    assert.equal(actDisp.isConfirmedDuplicate, false);

    // audit_invoice_register matches computeInvoiceDisplayBalances explicitly
    const auditCsv = buildFinancialReportCsv({
      kind: "audit_invoice_register",
      companyName: "Test Co",
      invoices: [dupInv, activeInv],
      asOfDate: AS_OF,
    });
    assert.match(auditCsv, /Historical Balance \(INR\),Eligible Outstanding \(INR\)/);
    assert.match(
      auditCsv,
      /l03-dup.*500320,,,,,,60000,440320,0,Partial.*CONFIRMED DUPLICATE,No/
    );
    assert.match(auditCsv, /l03-act.*500000,,,,,,100000,400000,400000,Partial.*none,Yes/);

    // L-04: Valid scoped same-vendor PO sharing po_number with another vendor's PO must NOT trigger false UNLINKED CROSS-VENDOR flag
    const sharedPoDpg = makePo({
      id: "po-dpg-shared",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_number: "PO-SHARED-101",
      total_amount: 500000,
    });
    const sharedPoApex = makePo({
      id: "po-apex-shared",
      company_id: COMPANY_A,
      vendor_id: "v-apex",
      po_number: "PO-SHARED-101",
      total_amount: 1200000,
    });
    const dpgUnlinkedValid = makeInvoice({
      id: "inv-l04-ok",
      company_id: COMPANY_A,
      vendor_id: "v-dpg",
      po_id: null,
      po_number: "PO-SHARED-101",
      po_match_status: "unmatched",
    });
    const poCsv = buildFinancialReportCsv({
      kind: "po_mismatch",
      companyName: "Test Co",
      invoices: [dpgUnlinkedValid],
      purchaseOrders: [sharedPoApex, sharedPoDpg],
      asOfDate: AS_OF,
    });
    assert.doesNotMatch(poCsv, /inv-l04-ok/);

    // L-05: Timezone-offset timestamps sort chronologically (10:00Z < 17:00+05:30 = 11:30Z)
    const vEarlierUtc = makeVendor({
      id: "v-earlier",
      company_id: COMPANY_A,
      name: "TZ Vendor",
      created_at: "2027-01-01T10:00:00Z", // 10:00 UTC
    });
    const vLaterIst = makeVendor({
      id: "v-later",
      company_id: COMPANY_A,
      name: "TZ Vendor",
      created_at: "2027-01-01T17:00:00+05:30", // 11:30 UTC (later!)
    });
    const vMiddleIst = makeVendor({
      id: "v-middle",
      company_id: COMPANY_A,
      name: "TZ Vendor",
      created_at: "2027-01-01T14:00:00+05:30", // 08:30 UTC (actually earliest!)
    });
    const tzRes = resolveCompanyVendorDeterministic({
      companyId: COMPANY_A,
      vendorName: "TZ Vendor",
      vendors: [vEarlierUtc, vLaterIst, vMiddleIst],
    });
    assert.equal(tzRes.status, "ambiguous");
    assert.deepEqual(
      tzRes.matches.map((v) => v.id),
      ["v-middle", "v-earlier", "v-later"]
    );
  });
});
