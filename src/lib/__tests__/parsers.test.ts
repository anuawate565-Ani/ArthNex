import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { minorUnitsToRupees, parseAmountStructured } from "../amountParser.ts";
import {
  computeSection16Interest,
  runLiquidityArbitrage,
  solveZeroOneKnapsack,
} from "../arbitrage.ts";
import {
  checkCreditTermCalculability,
  evaluateStatutoryDeadlineInput,
  parseCreditTermStructured,
} from "../creditTermParser.ts";
import { parseDateStructured } from "../dateParser.ts";
import { CalculationInputError } from "../parserTypes.ts";
import { normalizeDateToIso, parseInvoiceWithRules } from "../ruleParser.ts";
import type { Invoice, RbiBankRate, Vendor } from "../types.ts";

const SAMPLE_RATES: RbiBankRate[] = [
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

function makeVendor(): Vendor {
  return {
    id: "v1",
    company_id: "c1",
    name: "Vendor",
    udyam_number: "UDYAM-MH-26-0048291",
    udyam_format_valid: true,
    udyam_registration_date: "2021-01-01",
    enterprise_tier: "Micro",
    activity_type: "Manufacturing",
    supplier_eligibility_status: "Eligible",
    eligibility_reason: null,
    eligibility_source: "Test",
    eligibility_verified_at: "2027-01-01T00:00:00Z",
    is_43bh_eligible: true,
    created_at: "2027-01-01T00:00:00Z",
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "i1",
    company_id: "c1",
    vendor_id: "v1",
    invoice_number: "INV-1",
    amount: 100000,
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

describe("Structured Amount Parser (Tests 1-20)", () => {
  it("parses Western, Indian, ungrouped, rupee prefixes, explicit zero, and parenthesized negatives", () => {
    const cases: Array<[string, number]> = [
      ["1,234,567.89", 123456789],
      ["12,34,567.89", 123456789],
      ["1,23,45,678.00", 1234567800],
      ["12,345.00", 1234500],
      ["₹1,234.00", 123400],
      ["₹ 1,234.00", 123400],
      ["Rs. 1,234.00", 123400],
      ["Rs 1,234.00", 123400],
      ["INR 1,234.00", 123400],
      ["(1,234.00)", -123400],
      ["(5000)", -500000],
      ["-5000", -500000],
      ["-INR 5,000", -500000],
      ["- INR 5,000", -500000],
      ["-Rs. 5,000", -500000],
      ["- Rs. 5,000", -500000],
      ["INR -5,000", -500000],
      ["Rs. -5,000", -500000],
      ["-₹5,000", -500000],
      ["- ₹5,000", -500000],
      ["₹ -5,000", -500000],
      ["₹-5000", -500000],
      ["(INR 5,000)", -500000],
      ["( ₹5,000 )", -500000],
      ["( INR 5,000 )", -500000],
      ["( Rs. 5,000 )", -500000],
      ["1,234", 123400],
      ["0.00", 0],
    ];
    for (const [input, expectedMinor] of cases) {
      const res = parseAmountStructured(input);
      assert.equal(res.status, "ok", `Expected ok for ${input}`);
      assert.equal(res.value.amountMinor, expectedMinor);
      assert.equal(res.raw, input);
    }
  });

  it("rejects invalid grouping, malformed commas, combined negative-parens, ambiguous separators, and non-numeric/empty/null", () => {
    for (const badGroup of [
      "1,23,4567.00",
      "1,2345.00",
      "123,45.00",
      "1,234,56.00",
      ",123.00",
      "1,,234.00",
    ]) {
      const r = parseAmountStructured(badGroup);
      assert.equal(r.status, "unparsed");
      assert.equal(r.value, null);
      assert.equal(r.reason, "invalid_grouping");
      assert.equal(r.raw, badGroup);
    }

    for (const badNeg of [
      "-(1,234.00)",
      "(-1,234.00)",
      "-INR -5,000",
      "--5000",
      "+-5000",
      "- -INR 5,000",
      "+ -INR 5,000",
      "- (INR 5,000)",
      "(-5000)",
      "-(5000)",
      "-5000)",
      "\u22125000",
      "\u20135000",
      "\u20125000",
      "\u20155000",
      "\uFF0D5000",
      "\uFE635000",
      "Rs. 5,000\u2012",
      "Rs. 5,000\uFF0D",
      "5,000.00-",
      "(-INR 5,000)",
      "-(INR 5,000)",
      "INR-2027-001",
      "RS-2027-001",
      "INR - 2027 - 001",
      "RS - 2027 - 001",
      "5000 (USD)",
      "5000 (CR)",
      "5000 (DR)",
      "5000 CR",
      "5000 DR",
      "Rs. 5,000/-",
      "5,000/-",
      "Rs. 5,000 CR",
      "INR 5,000 DR",
      "Rs. 5,000 (CR)",
      "Rs. 5,000 (USD)",
      "Rs. 5,000 CHF",
      "Rs. 5,000 CNY",
      "Rs. 5,000 NZD",
      "Rs. 5,000 SEK",
      "Rs. 5,000 SAR",
      "Rs. 5,000 HKD",
      "INR 5,000 usd",
      "Rs. 5,000 credit",
      "Rs. 5,000 debit",
      "Rs. 5,000 approx.",
      "Rs. 5,000 per unit",
      "Rs. 5,000 less discount",
      "Equivalent in usd: (INR 41,500)",
      "USD 500 (INR 41,500)",
      "Rs. 5,000 (",
      "Rs. 5,000)",
      "5,000(",
      "5000 (Rs. -9,999)",
      "5000; actually -5000",
      "5000 incl. 1000 penalty",
      "-5000 (invalid)",
      "Rs. 5,000\u2212",
      "USD 5000",
      "5000 USD",
    ]) {
      const r = parseAmountStructured(badNeg);
      assert.equal(r.status, "unparsed", `Expected unparsed for ${badNeg}`);
      assert.equal(r.value, null);
      assert.equal(
        r.reason,
        "unrecognized_format",
        `Expected unrecognized_format for ${badNeg}`
      );
      assert.equal(r.raw, badNeg);
    }

    const bareDot = parseAmountStructured(".");
    assert.equal(bareDot.status, "unparsed");
    assert.equal(bareDot.value, null);
    assert.equal(bareDot.reason, "unrecognized_format");

    for (const ambig of ["1.234,56", "1500,50"]) {
      const r = parseAmountStructured(ambig);
      assert.equal(r.status, "ambiguous");
      assert.equal(r.value, null);
      assert.equal(r.reason, "ambiguous_separator");
      assert.equal(r.raw, ambig);
    }

    const emptyRes = parseAmountStructured("");
    assert.equal(emptyRes.status, "unparsed");
    assert.equal(emptyRes.reason, "empty");
    assert.equal(emptyRes.raw, "");

    const nullRes = parseAmountStructured(null);
    assert.equal(nullRes.status, "unparsed");
    assert.equal(nullRes.reason, "missing");
    assert.equal(nullRes.raw, null);

    const alphaRes = parseAmountStructured("abc");
    assert.equal(alphaRes.status, "unparsed");
    assert.equal(alphaRes.reason, "non_numeric");

    const multiDot = parseAmountStructured("1.23.45");
    assert.equal(multiDot.status, "unparsed");
    assert.equal(multiDot.reason, "unrecognized_format");

    const overRange = parseAmountStructured("1000000000000.00");
    assert.equal(overRange.status, "unparsed");
    assert.equal(overRange.reason, "out_of_range");
    assert.equal(overRange.value, null);

    const unsafeInt = parseAmountStructured("999999999999999999.00");
    assert.equal(unsafeInt.status, "unparsed");
    assert.equal(unsafeInt.reason, "out_of_range");
    assert.equal(unsafeInt.value, null);
  });
});

describe("Structured Date Parser (Tests 21-31)", () => {
  it("parses ISO, month-name, unambiguous numeric, and leap-year dates accurately", () => {
    const okCases: Array<[string, string]> = [
      ["2026-03-15", "2026-03-15"],
      ["15 March 2026", "2026-03-15"],
      ["15 July 2026", "2026-07-15"],
      ["25/03/2026", "2026-03-25"],
      ["03/25/2026", "2026-03-25"],
      ["29/02/2024", "2024-02-29"],
    ];
    for (const [input, iso] of okCases) {
      const r = parseDateStructured(input);
      assert.equal(r.status, "ok", `Expected ok for ${input}`);
      assert.equal(r.value, iso);
      assert.equal(r.raw, input);
    }
  });

  it("rejects ambiguous, impossible calendar, two-digit year, empty, and null dates without returning today", () => {
    const ambig = parseDateStructured("03/04/2026");
    assert.equal(ambig.status, "ambiguous");
    assert.equal(ambig.reason, "ambiguous_date");
    assert.equal(ambig.value, null);

    for (const invalid of ["31/02/2026", "29/02/2026"]) {
      const r = parseDateStructured(invalid);
      assert.equal(r.status, "unparsed");
      assert.equal(r.reason, "invalid_calendar_date");
      assert.equal(r.value, null);
    }

    const twoDigit = parseDateStructured("25/03/26");
    assert.equal(twoDigit.status, "ambiguous");
    assert.equal(twoDigit.reason, "two_digit_year");

    const empty = parseDateStructured("");
    assert.equal(empty.status, "unparsed");
    assert.equal(empty.reason, "empty");
    assert.equal(empty.raw, "");

    const missing = parseDateStructured(null);
    assert.equal(missing.status, "unparsed");
    assert.equal(missing.reason, "missing");
    assert.equal(missing.raw, null);

    // (F-13.D) Trailing garbage and malformed suffix text must be rejected strictly
    for (const trailing of [
      "2027-03-15 garbage",
      "2027-03-15T12:00:00Z",
      "15 March 2026 (extra)",
      "03/25/2026 foo",
      "2027-02-29",
    ]) {
      const r = parseDateStructured(trailing);
      assert.equal(r.status, "unparsed", `Expected unparsed for ${trailing}`);
      assert.equal(r.value, null);
    }
  });
});

describe("Structured Credit-Term Parser (Tests 32-47)", () => {
  it("parses valid numeric terms, bases, and explicit zero", () => {
    const c1 = parseCreditTermStructured("30 days");
    assert.equal(c1.status, "ok");
    assert.deepEqual(c1.value, { days: 30, basis: "unspecified" });

    const c2 = parseCreditTermStructured("net 45");
    assert.equal(c2.status, "ok");
    assert.deepEqual(c2.value, { days: 45, basis: "unspecified" });

    const c3 = parseCreditTermStructured("45 days from receipt");
    assert.equal(c3.status, "ok");
    assert.deepEqual(c3.value, { days: 45, basis: "receipt" });

    const c4 = parseCreditTermStructured("0 days");
    assert.equal(c4.status, "ok");
    assert.deepEqual(c4.value, { days: 0, basis: "unspecified" });

    const c5 = parseCreditTermStructured("net 0");
    assert.equal(c5.status, "ok");
    assert.deepEqual(c5.value, { days: 0, basis: "unspecified" });

    const c6 = parseCreditTermStructured("365 days");
    assert.equal(c6.status, "ok");
    assert.equal(c6.value.days, 365);

    const c7 = parseCreditTermStructured("30 days from acceptance");
    assert.equal(c7.status, "ok");
    assert.deepEqual(c7.value, { days: 30, basis: "acceptance" });
  });

  it("rejects unrecognized basis, non-numeric, conflicting, out-of-range, bare number, empty, and null", () => {
    const badBasis = parseCreditTermStructured("30 days from dispatch");
    assert.equal(badBasis.status, "ambiguous");
    assert.equal(badBasis.reason, "unrecognized_basis");

    for (const nonNum of ["payable on demand", "due on receipt", "immediate"]) {
      const r = parseCreditTermStructured(nonNum);
      assert.equal(r.status, "unparsed");
      assert.equal(r.reason, "non_numeric_term");
    }

    assert.equal(parseCreditTermStructured(null).reason, "missing");
    assert.equal(parseCreditTermStructured("").reason, "empty");

    for (const conflict of ["30-45 days", "30 days, net 45"]) {
      const r = parseCreditTermStructured(conflict);
      assert.equal(r.status, "ambiguous");
      assert.equal(r.reason, "ambiguous_term");
    }

    const overMax = parseCreditTermStructured("366 days");
    assert.equal(overMax.status, "ambiguous");
    assert.equal(overMax.reason, "out_of_range");

    const bare = parseCreditTermStructured("45");
    assert.equal(bare.status, "unparsed");
    assert.equal(bare.reason, "unrecognized_format");
  });
});

describe("Raw Text Preservation (Tests 48-50)", () => {
  it("preserves leading/trailing whitespace, null, and empty string exactly", () => {
    const a = parseAmountStructured("  ₹ 1,234.00  ");
    assert.equal(a.raw, "  ₹ 1,234.00  ");
    assert.equal(parseAmountStructured(null).raw, null);
    assert.equal(parseAmountStructured("").raw, "");

    const d = parseDateStructured("  2026-03-15  ");
    assert.equal(d.raw, "  2026-03-15  ");
    assert.equal(parseDateStructured(null).raw, null);
    assert.equal(parseDateStructured("").raw, "");

    const c = parseCreditTermStructured("  30 days  ");
    assert.equal(c.raw, "  30 days  ");
    assert.equal(parseCreditTermStructured(null).raw, null);
    assert.equal(parseCreditTermStructured("").raw, "");
  });
});

describe("Calculation Guards & Legacy Adapters (Tests 54-66)", () => {
  it("refuses unparsed/ambiguous inputs, unsupported bases, and <= 0 principals in statutory guard", () => {
    const okDate = parseDateStructured("2026-03-15");
    const okAmount = parseAmountStructured("1,234.00");
    const zeroAmount = parseAmountStructured("0.00");
    const ambigAmount = parseAmountStructured("1.234,56");
    const unparsedTerm = parseCreditTermStructured(null);
    const unspecifiedTerm = parseCreditTermStructured("30 days");
    const receiptTerm = parseCreditTermStructured("45 days from receipt");
    const acceptanceTerm = parseCreditTermStructured("45 days from acceptance");

    assert.equal(
      evaluateStatutoryDeadlineInput(okDate, okAmount, unparsedTerm).status,
      "incomplete"
    );
    assert.equal(
      evaluateStatutoryDeadlineInput(okDate, ambigAmount, acceptanceTerm).status,
      "incomplete"
    );
    assert.equal(
      evaluateStatutoryDeadlineInput(okDate, zeroAmount, acceptanceTerm).status,
      "incomplete"
    );
    assert.equal(
      evaluateStatutoryDeadlineInput(okDate, okAmount, unspecifiedTerm).status,
      "incomplete"
    );
    assert.equal(
      evaluateStatutoryDeadlineInput(okDate, okAmount, receiptTerm).status,
      "incomplete"
    );

    const valid = evaluateStatutoryDeadlineInput(okDate, okAmount, acceptanceTerm);
    assert.equal(valid.status, "ok");
    if (valid.status === "ok") {
      assert.equal(valid.amountMinor, 123400);
      assert.equal(minorUnitsToRupees(valid.amountMinor), 1234);
    }

    assert.equal(checkCreditTermCalculability(unspecifiedTerm).calculable, false);
    assert.equal(checkCreditTermCalculability(acceptanceTerm).calculable, true);
  });

  it("enforces positive finite principals in arbitrage.ts while allowing budget = 0", () => {
    for (const badAmount of [
      0,
      -100,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null as unknown as number,
      "" as unknown as number,
    ]) {
      assert.throws(
        () =>
          computeSection16Interest({
            invoice: makeInvoice({ amount: badAmount }),
            rbiRates: SAMPLE_RATES,
            rbiOverrideRate: null,
            asOfDate: "2027-03-23",
          }),
        CalculationInputError
      );
      assert.throws(
        () =>
          runLiquidityArbitrage({
            invoices: [makeInvoice({ amount: badAmount })],
            availableCashBudget: 500000,
            taxSlabRate: 25.17,
            taxRegime: "ITA_2025_37_2_G",
            rbiRates: SAMPLE_RATES,
            rbiOverrideRate: null,
            asOfDate: "2027-03-23",
          }),
        CalculationInputError
      );
      assert.throws(
        () =>
          solveZeroOneKnapsack(
            [{ id: "bad", amount: badAmount, taxImpact: 100, deadline: "2027-03-31" }],
            500000
          ),
        CalculationInputError
      );
    }

    // Zero available cash budget remains valid
    const zeroBudgetRes = runLiquidityArbitrage({
      invoices: [makeInvoice({ amount: 100000 })],
      availableCashBudget: 0,
      taxSlabRate: 25.17,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: SAMPLE_RATES,
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.equal(zeroBudgetRes.cashAllocated, 0);
    assert.equal(zeroBudgetRes.allocations.i1.category, "Unfunded Risk");
  });

  it("preserves valid invoice fields when credit terms are missing or verbal/unwritten", () => {
    assert.equal(normalizeDateToIso("03/04/2026"), null);
    assert.equal(normalizeDateToIso(null), null);

    const missingTermDoc = parseInvoiceWithRules(`
      Purchase Order PO-2027-88
      Supplier: Deccan Precision Gears Pvt Ltd
      Invoice No: DPG-2027-412
      Delivery Date: 14/02/2027
      Total Amount: ₹7,45,000
      Udyam: UDYAM-KA-08-0055123
    `);
    assert.equal(missingTermDoc.data.vendor_name, "Deccan Precision Gears Pvt Ltd");
    assert.equal(missingTermDoc.data.amount, 745000);
    assert.equal(missingTermDoc.data.delivery_date, "2027-02-14");
    assert.equal(missingTermDoc.data.agreed_credit_days, null);

    const verbalDoc = parseInvoiceWithRules(`
      Verbal Order
      Supplier: Deccan Precision Gears Pvt Ltd
      Invoice No: DPG-2027-413
      Delivery Date: 14/02/2027
      Total Amount: ₹1,00,000
    `);
    assert.equal(verbalDoc.data.agreed_credit_days, null);
    assert.equal(verbalDoc.data.has_written_agreement, false);

    const explicitZeroDoc = parseInvoiceWithRules(`
      Supplier: Deccan Precision Gears Pvt Ltd
      Invoice No: DPG-2027-414
      Delivery Date: 14/02/2027
      Payment Terms: 0 days
      Total Amount: ₹1,00,000
    `);
    assert.equal(explicitZeroDoc.data.agreed_credit_days, 0);

    const defectCollisionDoc = parseInvoiceWithRules(`
      Purchase Order PO-2027-99
      Supplier: Shree Castings Pvt Ltd
      Invoice No: SHR-2027-0310
      Delivery Date: 2027-03-03
      Total Amount: ₹4,80,000
      Objection raised within 15 days of delivery
      Reason: Tolerance deviation
    `);
    assert.equal(defectCollisionDoc.data.agreed_credit_days, null);
    assert.equal(defectCollisionDoc.data.detected_defect_dispute, true);

    const unspecifiedAgreementDoc = parseInvoiceWithRules(`
      Supplier: Test Co
      Invoice No: TST-01
      Delivery Date: 2027-03-01
      Total Amount: ₹1,00,000
    `);
    assert.equal(unspecifiedAgreementDoc.data.has_written_agreement, null);
    assert.equal(unspecifiedAgreementDoc.data.agreed_credit_days, null);

    const paymentTermsOnly = parseInvoiceWithRules(`
      Supplier: Test Co
      Invoice No: TST-02
      Delivery Date: 2027-03-01
      Payment Terms: 30 days
      Total Amount: ₹1,00,000
    `);
    assert.equal(paymentTermsOnly.data.has_written_agreement, null);
    assert.equal(paymentTermsOnly.data.agreed_credit_days, 30);

    const net30Only = parseInvoiceWithRules(`
      Supplier: Test Co
      Invoice No: TST-03
      Delivery Date: 2027-03-01
      Net-30
      Total Amount: ₹1,00,000
    `);
    assert.equal(net30Only.data.has_written_agreement, null);
    assert.equal(net30Only.data.agreed_credit_days, 30);

    const explicitPo = parseInvoiceWithRules(`
      Purchase Order PO-2027-10
      Supplier: Test Co
      Invoice No: TST-04
      Delivery Date: 2027-03-01
      Total Amount: ₹1,00,000
    `);
    assert.equal(explicitPo.data.has_written_agreement, true);
  });
});
