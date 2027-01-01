import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateTapOutput } from "../../../scripts/check-tap.mjs";
import { computeSection16Interest, runLiquidityArbitrage } from "../arbitrage.ts";
import { buildForm3CdClause22AuditNote, buildFinancialReportCsv } from "../exports.ts";
import { answerFinancialQuestionDeterministic } from "../financialAssistant.ts";
import { getInvoiceStatusPill } from "../invoiceStatus.ts";
import {
  computeInvoiceDisplayBalances,
  resolveHistoricalInvoiceStatus,
} from "../paymentLedger.ts";
import {
  buildAllocationRpcPayload,
  deriveAllocationStatus,
  normalizeMatchSku,
  summarizeAllocationQuantities,
  type ThreeWayMatchAllocation,
} from "../threeWayMatchClient.ts";
import type { Company, Invoice, RbiBankRate } from "../types.ts";

const COMPANY_ID = "00000000-0000-4000-8000-000000000901";

const BASE_COMPANY: Company = {
  id: COMPANY_ID,
  owner_id: "00000000-0000-4000-8000-000000000902",
  is_sandbox: true,
  name: "Audit Regression Pvt Ltd",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  available_cash_budget: 2500000,
  rbi_bank_rate_override: null,
  created_at: "2026-01-01T00:00:00Z",
};

const VERIFIED_RBI_RATE: RbiBankRate[] = [
  {
    id: "rbi-1",
    rate_percent: 6.25,
    effective_from: "2025-01-01",
    effective_to: null,
    source_url: "https://rbi.org.in/example",
    verified_at: "2026-01-01T00:00:00Z",
    verification_status: "VERIFIED",
  },
];

function makeFuturePaidInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "00000000-0000-4000-8000-000000000910",
    company_id: COMPANY_ID,
    vendor_id: "00000000-0000-4000-8000-000000000920",
    invoice_number: "AUD-HIST-001",
    amount: 1000000,
    delivery_date: "2026-01-01",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2026-01-16",
    acceptance_date: "2026-01-16",
    statutory_appointed_day: "2026-01-17",
    has_written_agreement: true,
    agreed_credit_days: 30,
    final_statutory_payment_deadline: "2026-02-15",
    interest_commencement_date: "2026-02-16",
    rule_applied_note: "Written 30-day contract",
    status: "Paid",
    paid_date: "2026-03-01",
    paid_amount: 1000000,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2026-01-01T00:00:00Z",
    duplicate_status: "none",
    po_match_status: "matched",
    vendor: {
      id: "00000000-0000-4000-8000-000000000920",
      company_id: COMPANY_ID,
      name: "Bharat Precision Ltd",
      udyam_number: "UDYAM-MH-26-0011223",
      udyam_format_valid: true,
      udyam_registration_date: "2022-01-01",
      enterprise_tier: "Micro",
      activity_type: "Manufacturing",
      supplier_eligibility_status: "Eligible",
      eligibility_reason: null,
      eligibility_source: "Portal",
      eligibility_verified_at: "2026-01-01T00:00:00Z",
      is_43bh_eligible: true,
      created_at: "2026-01-01T00:00:00Z",
    },
    payments: [
      {
        id: "pay-future-1",
        company_id: COMPANY_ID,
        invoice_id: "00000000-0000-4000-8000-000000000910",
        payment_date: "2026-03-01",
        amount: 1000000,
        payment_mode: "NEFT",
        reference_number: "UTR-MAR-001",
        status: "Confirmed",
        notes: null,
        created_at: "2026-03-01T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

describe("AUD-CI-01: strict TAP validator", () => {
  it("accepts a completely valid passing TAP suite", () => {
    const tap = [
      "1..3",
      "ok 1 - first check",
      "ok 2 - second check",
      "ok 3 - third check",
    ].join("\n");
    const res = validateTapOutput(tap, { suite: "valid.sql" });
    assert.equal(res.ok, true);
    assert.equal(res.planned, 3);
    assert.equal(res.passed, 3);
    assert.equal(res.failed, 0);
  });

  it("rejects a failing pgTAP assertion", () => {
    const res = validateTapOutput("1..2\nok 1 - a\nnot ok 2 - b\n", { suite: "f.sql" });
    assert.equal(res.ok, false);
    assert.equal(res.failed, 1);
  });

  it("rejects a whitespace-prefixed failing assertion", () => {
    const res = validateTapOutput("  1..2\n  ok 1 - a\n    not ok 2 - b\n", {
      suite: "ws.sql",
    });
    assert.equal(res.ok, false);
    assert.equal(res.failed, 1);
  });

  it("rejects a plan of 14 with only 13 recorded assertions", () => {
    const lines = ["1..14"];
    for (let i = 1; i <= 13; i++) lines.push(`ok ${i} - check ${i}`);
    const res = validateTapOutput(lines.join("\n"), { suite: "short.sql" });
    assert.equal(res.ok, false);
    assert.match(res.errors.join("\n"), /planned 14, executed 13/i);
  });

  it("rejects SQL errors, bailouts, skips, duplicate numbers, and malformed lines", () => {
    assert.equal(validateTapOutput("1..1\nERROR: relation missing\n").ok, false);
    assert.equal(validateTapOutput("1..1\nBail out! db crashed\n").ok, false);
    assert.equal(validateTapOutput("1..1\nok 1 - skipped # SKIP reason\n").ok, false);
    assert.equal(validateTapOutput("1..2\nok 1 - a\nok 1 - dup\n").ok, false);
    assert.equal(validateTapOutput("1..1\nok 1 - a\nrandom garbage line\n").ok, false);
    assert.equal(
      validateTapOutput("1..2\nok 1 - a\n# Looks like you planned 2 tests but ran 1.\n")
        .ok,
      false
    );
  });
});

describe("AUD-ARB-01 & AUD-ARB-02: historical as-of balances and status consistency", () => {
  it("reports Paid ₹0, Outstanding ₹10,00,000, and Pending status at 2026-02-15 for a payment on 2026-03-01", () => {
    const inv = makeFuturePaidInvoice();
    const cutoff = "2026-02-15";

    assert.equal(resolveHistoricalInvoiceStatus(inv, inv.payments, cutoff), "Pending");
    assert.equal(resolveHistoricalInvoiceStatus(inv, inv.payments, "2026-03-01"), "Paid");

    const disp = computeInvoiceDisplayBalances(inv, inv.payments, cutoff);
    assert.equal(disp.confirmedPaid, 0);
    assert.equal(disp.historicalBalance, 1000000);
    assert.equal(disp.eligibleOutstandingAmount, 1000000);
    assert.equal(disp.historicalStatus, "Pending");

    const auditCsv = buildFinancialReportCsv({
      kind: "audit_invoice_register",
      companyName: BASE_COMPANY.name,
      invoices: [inv],
      asOfDate: cutoff,
    });
    assert.match(
      auditCsv,
      /AUD-HIST-001.*1000000.*0,1000000,1000000,Pending,matched,none,Yes/
    );
    assert.doesNotMatch(auditCsv, /1000000,1000000,Paid/);

    const regCsv = buildFinancialReportCsv({
      kind: "invoice_register",
      companyName: BASE_COMPANY.name,
      invoices: [inv],
      asOfDate: cutoff,
    });
    assert.match(regCsv, /AUD-HIST-001.*0,1000000,Pending/);

    const openCsv = buildFinancialReportCsv({
      kind: "outstanding_payables",
      companyName: BASE_COMPANY.name,
      invoices: [inv],
      asOfDate: cutoff,
    });
    assert.match(openCsv, /AUD-HIST-001.*0,1000000,Pending/);

    const copilot = answerFinancialQuestionDeterministic({
      question: "Tell me about AUD-HIST-001",
      company: BASE_COMPANY,
      invoices: [inv],
      purchaseOrders: [],
      rbiRates: VERIFIED_RBI_RATE,
      asOfDate: cutoff,
    });
    assert.match(copilot.answer, /Confirmed Paid: \*\*₹0\*\*/);
    assert.match(copilot.answer, /Outstanding Amount: \*\*₹10,00,000\*\*/);
    assert.match(copilot.answer, /Status: \*\*Pending\*\*/);

    const pill = getInvoiceStatusPill(inv, cutoff);
    assert.notEqual(pill.label, "Paid");

    const note = buildForm3CdClause22AuditNote({
      company: BASE_COMPANY,
      invoice: inv,
      allocation: undefined,
      taxRegime: BASE_COMPANY.tax_regime,
      taxSlabRate: BASE_COMPANY.tax_slab_rate,
      fyEndDate: "2026-03-31",
      asOfDate: cutoff,
    });
    assert.match(note, /Settlement Status\s+: Pending/);
    assert.doesNotMatch(note, /Paid 2026-03-01/);
  });

  it("handles partial payments and reversed payments around cutoff consistently", () => {
    const inv = makeFuturePaidInvoice({
      status: "Pending",
      paid_date: null,
      paid_amount: 0,
      payments: [
        {
          id: "p1",
          company_id: COMPANY_ID,
          invoice_id: "00000000-0000-4000-8000-000000000910",
          payment_date: "2026-02-10",
          amount: 400000,
          payment_mode: "NEFT",
          reference_number: "UTR-1",
          status: "Confirmed",
          notes: null,
          created_at: "2026-02-10T00:00:00Z",
        },
        {
          id: "p2",
          company_id: COMPANY_ID,
          invoice_id: "00000000-0000-4000-8000-000000000910",
          payment_date: "2026-02-12",
          amount: 300000,
          payment_mode: "NEFT",
          reference_number: "UTR-2",
          status: "Reversed",
          reversed_on: "2026-02-20",
          notes: null,
          created_at: "2026-02-12T00:00:00Z",
        },
      ],
    });
    // At 2026-02-15: p1 + p2 active = 7,00,000 paid, 3,00,000 remaining -> Partial
    const d1 = computeInvoiceDisplayBalances(inv, inv.payments, "2026-02-15");
    assert.equal(d1.confirmedPaid, 700000);
    assert.equal(d1.historicalBalance, 300000);
    assert.equal(d1.historicalStatus, "Partial");

    // At 2026-02-25: p2 reversed on 2026-02-20 -> 4,00,000 paid, 6,00,000 remaining -> Partial
    const d2 = computeInvoiceDisplayBalances(inv, inv.payments, "2026-02-25");
    assert.equal(d2.confirmedPaid, 400000);
    assert.equal(d2.historicalBalance, 600000);
    assert.equal(d2.historicalStatus, "Partial");
  });
});

describe("AUD-FIN-01: projected interest excludes future payments by default", () => {
  it("keeps default 30-day projection unchanged by a future confirmed payment after asOfDate", () => {
    const unpaid = makeFuturePaidInvoice({
      status: "Pending",
      paid_date: null,
      paid_amount: 0,
      payments: [],
    });
    const futurePaid = makeFuturePaidInvoice({
      status: "Paid",
      paid_date: "2026-03-01",
      paid_amount: 1000000,
      payments: [
        {
          id: "pf",
          company_id: COMPANY_ID,
          invoice_id: "00000000-0000-4000-8000-000000000910",
          payment_date: "2026-03-01",
          amount: 1000000,
          payment_mode: "NEFT",
          reference_number: "FUT-1",
          status: "Confirmed",
          notes: null,
          created_at: "2026-03-01T00:00:00Z",
        },
      ],
    });

    const asOf = "2026-02-20";
    const intUnpaid = computeSection16Interest({
      invoice: unpaid,
      rbiRates: VERIFIED_RBI_RATE,
      rbiOverrideRate: null,
      asOfDate: asOf,
    });
    const intFutureDefault = computeSection16Interest({
      invoice: futurePaid,
      rbiRates: VERIFIED_RBI_RATE,
      rbiOverrideRate: null,
      asOfDate: asOf,
    });
    const intFutureScheduled = computeSection16Interest({
      invoice: futurePaid,
      rbiRates: VERIFIED_RBI_RATE,
      rbiOverrideRate: null,
      asOfDate: asOf,
      includeScheduledFuturePayments: true,
    });

    // Historical accrual matches strictly
    assert.equal(intFutureDefault.actualAccruedInterest, intUnpaid.actualAccruedInterest);
    // Default projection does NOT silently treat 2026-03-01 payment as already settled
    assert.equal(intFutureDefault.projectedInterest, intUnpaid.projectedInterest);
    assert.ok((intFutureDefault.projectedInterest ?? 0) > 0);
    // Explicit scheduled-payment scenario reduces projected interest
    assert.ok(
      (intFutureScheduled.projectedInterest ?? 0) <
        (intFutureDefault.projectedInterest ?? 0)
    );
  });

  it("handles payment on asOfDate, beyond horizon, and reversed before/after asOfDate", () => {
    const asOf = "2026-02-20";
    const onCutoff = makeFuturePaidInvoice({
      payments: [
        {
          id: "pon",
          company_id: COMPANY_ID,
          invoice_id: "00000000-0000-4000-8000-000000000910",
          payment_date: asOf,
          amount: 1000000,
          payment_mode: "NEFT",
          reference_number: null,
          status: "Confirmed",
          notes: null,
          created_at: `${asOf}T00:00:00Z`,
        },
      ],
    });
    const resOnCutoff = computeSection16Interest({
      invoice: onCutoff,
      rbiRates: VERIFIED_RBI_RATE,
      rbiOverrideRate: null,
      asOfDate: asOf,
    });
    assert.equal(resOnCutoff.projectedInterest, 0);

    const revBefore = makeFuturePaidInvoice({
      status: "Pending",
      paid_date: null,
      paid_amount: 0,
      payments: [
        {
          id: "pr1",
          company_id: COMPANY_ID,
          invoice_id: "00000000-0000-4000-8000-000000000910",
          payment_date: "2026-02-17",
          amount: 1000000,
          payment_mode: "NEFT",
          reference_number: null,
          status: "Reversed",
          reversed_on: "2026-02-19",
          notes: null,
          created_at: "2026-02-17T00:00:00Z",
        },
      ],
    });
    const resRevBefore = computeSection16Interest({
      invoice: revBefore,
      rbiRates: VERIFIED_RBI_RATE,
      rbiOverrideRate: null,
      asOfDate: asOf,
    });
    assert.ok((resRevBefore.projectedInterest ?? 0) > 0);

    // Missing RBI rate still stays null (never converted to 0)
    const missingRate = runLiquidityArbitrage({
      invoices: [revBefore],
      availableCashBudget: 0,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [],
      rbiOverrideRate: null,
      asOfDate: asOf,
    });
    assert.equal(missingRate.actualAccruedInterestTotal, null);
    assert.equal(missingRate.projectedInterestTotal, null);
    assert.equal(missingRate.rateStatus, "unavailable");
  });
});

describe("AUD-021-03: three-way match client helpers", () => {
  it("normalizes SKU/unit, derives honest classification, and tracks remaining quantities", () => {
    assert.equal(normalizeMatchSku("  shaft-22  "), "SHAFT-22");
    assert.equal(normalizeMatchSku("a   b"), "A B");

    const allocations: ThreeWayMatchAllocation[] = [
      {
        id: "alloc-1",
        company_id: COMPANY_ID,
        invoice_id: "inv-1",
        po_id: "po-1",
        po_line_id: "pl-1",
        invoice_line_id: "il-1",
        receipt_id: "grn-1",
        line_sku: "SHAFT-22",
        unit: "NOS",
        allocated_qty: 15,
        unit_price: 100,
        tax_rate: 18,
        match_status: "Partially Matched",
        rule_version: "decision-v3",
        match_version: 1,
        request_id: "req-1",
        created_by: null,
        created_at: "2026-02-01T00:00:00Z",
      },
    ];
    const summary = summarizeAllocationQuantities({
      receipt: { id: "grn-1", accepted: 50 },
      invoiceLine: { id: "il-1", quantity: 40 },
      allocations,
    });
    assert.equal(summary.receiptAllocated, 15);
    assert.equal(summary.receiptRemaining, 35);
    assert.equal(summary.invoiceLineAllocated, 15);
    assert.equal(summary.invoiceLineRemaining, 25);
    assert.equal(summary.maxAllocatable, 25);

    assert.equal(
      deriveAllocationStatus({
        invoiceLine: { quantity: 40, unit_price: 120, tax_rate: 18 },
        poLine: { unit_price: 100, tax_rate: 18 },
        previouslyAllocatedOnLine: 15,
        allocatedQty: 25,
      }),
      "Mismatch"
    );
    assert.equal(
      deriveAllocationStatus({
        invoiceLine: { quantity: 40, unit_price: 100, tax_rate: 18 },
        poLine: { unit_price: 100, tax_rate: 18 },
        previouslyAllocatedOnLine: 15,
        allocatedQty: 25,
      }),
      "Matched"
    );

    const payload = buildAllocationRpcPayload({
      companyId: COMPANY_ID,
      invoiceId: "inv-1",
      poId: "po-1",
      receiptId: "grn-1",
      invoiceLine: {
        id: "il-1",
        sku: " shaft-22 ",
        unit: "nos",
        quantity: 40,
        unit_price: 100,
        tax_rate: 18,
      },
      poLine: { sku: "SHAFT-22", unit: "NOS", unit_price: 100, tax_rate: 18 },
      allocatedQty: 25,
      matchStatus: "Matched",
      matchVersion: 2,
      requestId: "req-2",
    });
    assert.equal(payload.p_invoice_line_id, "il-1");
    assert.equal(payload.p_line_sku, "SHAFT-22");
    assert.equal(payload.p_unit, "NOS");
  });
});
