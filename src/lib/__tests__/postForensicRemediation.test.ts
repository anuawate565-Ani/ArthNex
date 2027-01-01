import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { forecast, type CashInput } from "../decisionSupport.ts";
import {
  buildFinancialReportCsv,
  buildFormMsme1Csv,
  classifyMsme1Bucket,
} from "../exports.ts";
import {
  locateFields,
  readFieldEvidence,
  validateEvidencePayload,
} from "../fieldEvidence.ts";
import { computeInvoiceBalance, getAsOfPaidDate } from "../paymentLedger.ts";
import type { ExtractedInvoiceData, Invoice, Vendor } from "../types.ts";

function makeVendor(overrides: Partial<Vendor> = {}): Vendor {
  return {
    id: "v1",
    company_id: "c1",
    name: "Apex Precision Tools",
    udyam_number: "UDYAM-MH-26-0048291",
    udyam_format_valid: true,
    udyam_registration_date: "2021-04-12",
    enterprise_tier: "Micro",
    activity_type: "Manufacturing",
    supplier_eligibility_status: "Eligible",
    eligibility_reason: null,
    eligibility_source: "Portal Check",
    eligibility_verified_at: "2026-01-01T00:00:00Z",
    is_43bh_eligible: true,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-fin-1",
    company_id: "c1",
    vendor_id: "v1",
    invoice_number: "FIN-2026-001",
    amount: 10000,
    delivery_date: "2026-01-01",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2026-01-01",
    acceptance_date: "2026-01-01",
    statutory_appointed_day: "2026-01-17",
    has_written_agreement: true,
    agreed_credit_days: 30,
    final_statutory_payment_deadline: "2026-01-31",
    interest_commencement_date: "2026-02-01",
    rule_applied_note: "Contractual Credit (30d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2026-01-01T00:00:00Z",
    vendor: makeVendor(),
    ...overrides,
  };
}

describe("Post-Forensic Audit Remediation Regression Suite", () => {
  it("FIN-001: historical MSME-1 report never lets future payments alter past cutoff state", () => {
    const inv = makeInvoice({
      status: "Paid",
      paid_date: "2026-03-01",
      paid_amount: 10000,
      payments: [
        {
          id: "pay-future",
          company_id: "c1",
          invoice_id: "inv-fin-1",
          payment_date: "2026-03-01",
          amount: 10000,
          payment_mode: "NEFT",
          reference_number: "UTR-FUT",
          status: "Confirmed",
          notes: null,
          created_at: "2026-03-01T00:00:00Z",
        },
      ],
    });

    // Before payment cutoff (2026-02-01): MUST be Pending <= 45 Days (unpaid)
    const before = classifyMsme1Bucket(inv, "2026-02-01");
    assert.equal(before.asOfStatus, "Pending");
    assert.equal(before.asOfPaidDate, null);
    assert.equal(before.bucket, "Pending <= 45 Days");

    const csvBefore = buildFormMsme1Csv({
      companyName: "Test Co",
      invoices: [inv],
      asOfDate: "2026-02-01",
    });
    assert.match(csvBefore, /,Pending,,31,Pending <= 45 Days,/);
    assert.doesNotMatch(csvBefore, /2026-03-01/);
    assert.doesNotMatch(csvBefore, /Paid > 45 Days/);

    // After payment cutoff (2026-03-10): MUST be Paid > 45 Days (59d)
    const after = classifyMsme1Bucket(inv, "2026-03-10");
    assert.equal(after.asOfStatus, "Paid");
    assert.equal(after.asOfPaidDate, "2026-03-01");
    assert.equal(after.bucket, "Paid > 45 Days");
    assert.equal(after.elapsedDays, 59);

    // Partial payment before cutoff
    const partial = makeInvoice({
      status: "Pending",
      paid_amount: 4000,
      payments: [
        {
          id: "pay-part",
          company_id: "c1",
          invoice_id: "inv-fin-1",
          payment_date: "2026-01-20",
          amount: 4000,
          payment_mode: "NEFT",
          reference_number: null,
          status: "Confirmed",
          notes: null,
          created_at: "2026-01-20T00:00:00Z",
        },
      ],
    });
    assert.equal(classifyMsme1Bucket(partial, "2026-02-01").asOfStatus, "Partial");
    assert.equal(getAsOfPaidDate(partial, partial.payments, "2026-02-01"), null);

    // Payment reversal after cutoff preserves historical Paid state on 2026-02-01
    const reversedAfter = makeInvoice({
      status: "Pending",
      payments: [
        {
          id: "pay-rev",
          company_id: "c1",
          invoice_id: "inv-fin-1",
          payment_date: "2026-01-20",
          amount: 10000,
          payment_mode: "NEFT",
          reference_number: null,
          status: "Reversed",
          reversed_on: "2026-02-10",
          notes: null,
          created_at: "2026-01-20T00:00:00Z",
        },
      ],
    });
    assert.equal(classifyMsme1Bucket(reversedAfter, "2026-02-01").asOfStatus, "Paid");
    assert.equal(classifyMsme1Bucket(reversedAfter, "2026-02-15").asOfStatus, "Pending");

    // paid_invoices CSV also respects as-of cutoff
    const paidCsvBefore = buildFinancialReportCsv({
      kind: "paid_invoices",
      companyName: "Test Co",
      invoices: [inv],
      asOfDate: "2026-02-01",
    });
    assert.doesNotMatch(paidCsvBefore, /FIN-2026-001/);
  });

  it("FIN-002: cash flow forecast includes future-delivered obligations whose due date falls in horizon", () => {
    const opening: CashInput = {
      id: "open-1",
      company_id: "c1",
      kind: "opening",
      effective_date: "2026-01-01",
      amount: 50000,
      collected: 0,
      source: "Bank statement",
    };
    const futureDueIn30 = makeInvoice({
      id: "fut-in",
      delivery_date: "2026-01-05",
      final_statutory_payment_deadline: "2026-01-10",
      amount: 10000,
    });
    const futureDueOutside30 = makeInvoice({
      id: "fut-out",
      delivery_date: "2026-01-20",
      final_statutory_payment_deadline: "2026-02-20",
      amount: 5000,
    });

    const f30 = forecast(
      "c1",
      "2026-01-01",
      30,
      [opening],
      [futureDueIn30, futureDueOutside30]
    );
    assert.equal(f30.closing, 40000);
    assert.equal(f30.included.length, 1);
    assert.equal(f30.included[0].id, "fut-in");
    assert.equal(f30.included[0].kind, "expected obligation");
    assert.ok(
      f30.excluded.some((e) => e.id === "fut-out" && e.reason === "after_horizon")
    );

    const f60 = forecast(
      "c1",
      "2026-01-01",
      60,
      [opening],
      [futureDueIn30, futureDueOutside30]
    );
    assert.equal(f60.closing, 35000);
  });

  it("FIN-003: legacy partial paid_amount without dated payment rows marks historyIncomplete true", () => {
    const legacyPartialWithSummaryDate = makeInvoice({
      status: "Pending",
      amount: 10000,
      paid_amount: 4000,
      paid_date: "2026-01-15",
      payments: [],
    });
    const bal = computeInvoiceBalance(legacyPartialWithSummaryDate, [], "2026-02-01");
    assert.equal(bal.confirmedPaid, 4000);
    assert.equal(bal.outstandingAmount, 6000);
    assert.equal(bal.historyIncomplete, true);

    const legacyNoDate = makeInvoice({
      status: "Paid",
      amount: 10000,
      paid_amount: 10000,
      paid_date: null,
      payments: [],
    });
    assert.equal(
      computeInvoiceBalance(legacyNoDate, [], "2026-02-01").historyIncomplete,
      true
    );

    const fullyDated = makeInvoice({
      status: "Pending",
      amount: 10000,
      paid_amount: 4000,
      payments: [
        {
          id: "p-dated",
          company_id: "c1",
          invoice_id: "inv-fin-1",
          payment_date: "2026-01-15",
          amount: 4000,
          payment_mode: "NEFT",
          reference_number: null,
          status: "Confirmed",
          notes: null,
          created_at: "2026-01-15T00:00:00Z",
        },
      ],
    });
    assert.equal(
      computeInvoiceBalance(fullyDated, fullyDated.payments, "2026-02-01")
        .historyIncomplete,
      false
    );
  });

  it("AI-001: locateFields supports normalized INR amounts, line-item spans, and strips fabricated client locations", () => {
    const fields = locateFields(
      {
        amount: 11800,
        invoice_number: "E2E-101",
        line_items: [
          {
            description: "Precision Valve Ring",
            quantity: 10,
            unit: "NOS",
            unit_price: 1000,
            line_total: 10000,
          },
        ],
      } as unknown as ExtractedInvoiceData,
      [
        "Invoice E2E-101\nGrand Total: INR 11,800.00",
        "Item: Precision Valve Ring Qty 10 Total ₹10,000.00",
      ],
      true
    );

    const amt = fields.find((f) => f.field === "amount");
    assert.equal(amt?.page, 1);
    assert.equal(amt?.confidence, "normalized");
    assert.match(amt?.excerpt ?? "", /11,800\.00/);

    const liDesc = fields.find((f) => f.field === "line_items[0].description");
    assert.equal(liDesc?.page, 2);
    assert.equal(liDesc?.confidence, "exact");

    const liTot = fields.find((f) => f.field === "line_items[0].line_total");
    assert.equal(liTot?.page, 2);
    assert.equal(liTot?.confidence, "normalized");

    // Fabricated client evidence without excerpt MUST downgrade to unavailable
    const validated = validateEvidencePayload([
      {
        field: "amount",
        original: "11800",
        reviewed: "11800",
        excerpt: null,
        page: 1,
        offset: 12,
        confidence: "exact",
      },
    ]);
    assert.equal(validated[0].page, null);
    assert.equal(validated[0].offset, null);
    assert.equal(validated[0].confidence, "unavailable");

    assert.equal(
      readFieldEvidence(JSON.stringify({ version: "intake-v2", fields }))?.length,
      fields.length
    );
  });

  it("DB-001 & FEAT-001: CI does not reapply non-idempotent 019 at head and migration 020 pgTAP plan matches", () => {
    const ci = readFileSync(resolve(process.cwd(), ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /020_post_forensic_remediation\.sql/);
    assert.match(ci, /post_forensic_remediation_test\.sql/);
    assert.doesNotMatch(ci, /Re-apply head migrations \(011-019\)/);

    const m20Test = readFileSync(
      resolve(process.cwd(), "supabase/tests/post_forensic_remediation_test.sql"),
      "utf8"
    );
    const planMatch = m20Test.match(/SELECT plan\((\d+)\);/);
    assert.ok(planMatch, "post_forensic_remediation_test.sql must declare plan(N)");
    const assertions = (
      m20Test.match(/\bSELECT\s+(?:is|ok|lives_ok|throws_ok)\s*\(/g) ?? []
    ).length;
    assert.equal(assertions, Number(planMatch[1]));
  });
});
