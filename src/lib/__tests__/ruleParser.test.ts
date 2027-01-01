import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isValidUdyamFormat,
  normalizeDateToIso,
  parseInvoiceStructured,
  parseInvoiceWithRules,
} from "../ruleParser.ts";

describe("ruleParser", () => {
  it("validates strict UDYAM-XX-00-0000000 syntax", () => {
    assert.equal(isValidUdyamFormat("UDYAM-MH-26-0048291"), true);
    assert.equal(isValidUdyamFormat("udyam-mh-26-0048291"), true);
    assert.equal(isValidUdyamFormat("UDYAM-MH-26-12345"), false);
    assert.equal(isValidUdyamFormat(null), false);
  });

  it("normalizes ISO, DMY, and text dates accurately", () => {
    assert.equal(normalizeDateToIso("2027-02-13"), "2027-02-13");
    assert.equal(normalizeDateToIso("13/02/2027"), "2027-02-13");
    assert.equal(normalizeDateToIso("18 March 2027"), "2027-03-18");
    assert.equal(normalizeDateToIso("31/02/2027"), null);
  });

  it("extracts explicit PO fields without guessing unstated tier/activity", () => {
    const res = parseInvoiceWithRules(`
      Purchase Order PO-2027-88
      Supplier: Deccan Precision Gears Pvt Ltd
      Invoice No: DPG-2027-412
      Delivery Date: 14/02/2027
      Payment Terms: Net-90
      Total Amount: ₹7,45,000
      Udyam: UDYAM-KA-08-0055123
    `);

    assert.equal(res.source, "rules_fallback");
    assert.equal(res.data.vendor_name, "Deccan Precision Gears Pvt Ltd");
    assert.equal(res.data.udyam_number, "UDYAM-KA-08-0055123");
    assert.equal(res.data.udyam_format_valid, true);
    assert.equal(res.data.enterprise_tier, "Unknown");
    assert.equal(res.data.activity_type, "Unknown");
    assert.equal(res.data.invoice_number, "DPG-2027-412");
    assert.equal(res.data.amount, 745000);
    assert.equal(res.data.delivery_date, "2027-02-14");
    assert.equal(res.data.has_written_agreement, true);
    assert.equal(res.data.agreed_credit_days, 90);
    assert.ok(res.warnings.length >= 2);
  });

  it("extracts explicit tier, activity, and defect rejection signals", () => {
    const res = parseInvoiceWithRules(`
      Vendor: Shree Castings Pvt Ltd (Micro Enterprise, Manufacturing)
      Udyam: UDYAM-MH-26-0031105
      Invoice No: SHR-2027-0309
      Delivery Date: 2027-03-03
      Amount: INR 4,80,000
      Subject: Quality Rejection Memo - Tolerance deviation
      Objection Date: 2027-03-11
      Reason: Bore diameter out of spec by 0.09mm
    `);

    assert.equal(res.data.enterprise_tier, "Micro");
    assert.equal(res.data.activity_type, "Manufacturing");
    assert.equal(res.data.agreed_credit_days, null);
    assert.equal(res.data.detected_defect_dispute, true);
    assert.equal(res.data.defect_objection_date, "2027-03-11");
    assert.match(res.data.defect_reason ?? "", /Bore diameter/i);
  });

  it("preserves negative, parenthesized, currency-prefixed negative, and positive amounts without dropping sign", () => {
    const validCases: Array<[string, number]> = [
      ["Invoice Amount: -5000", -5000],
      ["Amount -5000", -5000],
      ["Amount: - 5000", -5000],
      ["Amount: - ₹5,000", -5000],
      ["Invoice Amount: (5000)", -5000],
      ["Total: -INR 5,000", -5000],
      ["Total: -Rs. 5,000", -5000],
      ["Invoice Amount: INR -5,000", -5000],
      ["Payable Amount: Rs. -5,000", -5000],
      ["Amount Due: ₹5,000", 5000],
      ["Total Due: INR 12,500", 12500],
      ["Total Payable Amount: ₹25,000", 25000],
      ["-INR 5,000", -5000],
      ["- INR 5,000", -5000],
      ["-Rs. 5,000", -5000],
      ["- Rs. 5,000", -5000],
      ["INR -5,000", -5000],
      ["-₹5,000", -5000],
      ["- ₹5,000", -5000],
      ["₹-5000", -5000],
      ["(INR 5,000)", -5000],
      ["( ₹5,000 )", -5000],
      ["( INR 5,000 )", -5000],
      ["( Rs. 5,000 )", -5000],
      ["Invoice Amount: ₹5,000", 5000],
      ["Invoice Amount: 5,000", 5000],
      ["Invoice Amount: Rs. 5,000 (incl. GST)", 5000],
      ["Pay Rs. 5,000 (incl. GST)", 5000],
      ["Pay Rs. 5,000.", 5000],
      ["Balance: Rs. 5,000.", 5000],
      ["Invoice Amount: Rs. 5,000.", 5000],
      ["(see Rs. 5,000)", 5000],
      ["Ref: RS-2027-001\nDue ₹5,000", 5000],
      ["Ref: INR - 2027 - 001\nTotal Amount: 5000", 5000],
      ["Discount Amount: -500\nTotal Amount: 5000", 5000],
      [
        "Tax Amount: ₹900\nPaid Amount: ₹1,000\nPrevious Balance: ₹2,000\nTotal Amount: 5000",
        5000,
      ],
      [
        "Total Items: 12\nTotal Qty: 50\nTotal Tax: 900\nTotal Discount: 200\nAmount Due: ₹5,000",
        5000,
      ],
      ["Total Tax ₹900\nAmount Due: ₹5,000", 5000],
      ["Amount in words: Five thousand only\nTotal Amount: 5000", 5000],
      ["Discount Rs. 500, Payable Rs. 5,000", 5000],
      // Single-line pipe- & dash-delimited headers
      [
        "Invoice No: INV-2027-01 | Date: 2027-03-01 | PO: PO-2027-88 | Amount: ₹5,000",
        5000,
      ],
      [
        "PO-2027-88 | Supplier: Apex | Invoice No: INV-101 | Total Payable Amount: INR 12,000",
        12000,
      ],
      ["INV-2027-01 - Date: 2027-03-01 - PO: PO-99 - Amount: ₹5,000", 5000],
      ["Discount Amount: -500 | Total Amount: ₹5,000", 5000],
      // Non-total lines excluded while valid totals on subsequent lines still match
      [
        "Credit Note: ₹500\nShipping: ₹200\nFreight: ₹100\nRound Off: ₹2\nRefund: ₹50\nDue ₹5,000",
        5000,
      ],
      [
        "Debit Note: ₹300\nOpening Balance: ₹1,000\nClosing Balance: ₹1,200\nAdvance: ₹400\nPaid: ₹500\nTotal Amount: ₹5,000",
        5000,
      ],
      // Header splitting for Payment Terms, Due, Notes, Invoice, bare PO, and Pay
      ["Invoice: INV-2027-01 | Due: ₹5,000 | Notes: Paid ₹0", 5000],
      [
        "Payment Terms: Net-30 | Due Date: 2027-03-31 | PO PO-2027-88 | Pay Rs. 5,000",
        5000,
      ],
      ["Due: ₹5,000 | Pay By: 2027-03-31 | Notes: ref RS-2027-001", 5000],
      // M1: Due date / credit-term metadata does not poison primary totals
      ["Total Amount: 5000 | Due: 2027-03-31", 5000],
      ["Due: 2027-03-31\nTotal Amount: ₹5,000", 5000],
      ["Due: 30 days\nTotal Amount: ₹5,000", 5000],
      // M2: Valid invoice-total formats & document-type prefixes
      ["Tax Invoice Total Amount: ₹5,000", 5000],
      ["Tax Invoice: ₹5,000", 5000],
      ["GST Invoice: ₹5,000", 5000],
      ["Tax Invoice; Total Amount: ₹5,000", 5000],
      ["Discount ₹500; Total Amount: ₹5,000", 5000],
      ["Bill Total: ₹5,000", 5000],
      ["PO Total: ₹5,000", 5000],
      ["Invoice Total Amount: ₹5,000", 5000],
      ["Invoice Amount Payable: ₹5,000", 5000],
      ["Total Invoice ₹5,000", 5000],
      ["Due Amount: 5,000", 5000],
      ["Ref: RS-2027-001 - Pay ₹5,000", 5000],
      ["Total Cost/Unit: ₹100\nTotal: ₹5,000", 5000],
      ["Total Amount (INR): 5,000", 5000],
      ["— 100 items\nPay ₹5,000", 5000],
      // R1: Itemized invoices and deposits with explicit labeled total resolve to total
      ["Item A ₹1,000\nItem B ₹2,000\nGrand Total: ₹3,000", 3000],
      ["Item A ₹1,000\nItem B ₹2,000\nTotal: ₹3,000", 3000],
      ["Item 1: ₹1,000\nItem 2: ₹2,000\nGrand Total: ₹3,000", 3000],
      ["Consulting Fee ₹2,000\nSupport Fee ₹3,000\nGrand Total: ₹5,000", 5000],
      ["Total Amount: ₹5,000\nDeposit ₹1,000", 5000],
      // R2: Document number before explicit Grand Total & wrapped Amount label
      ["Tax Invoice: 101\nGrand Total: ₹5,000", 5000],
      ["Tax Invoice: Amount: ₹5,000", 5000],
      // Agreeing primary & secondary totals
      ["Total Amount: ₹5,000\nAmount: ₹5,000", 5000],
    ];

    for (const [doc, expected] of validCases) {
      const res = parseInvoiceStructured(doc);
      assert.equal(
        res.amountResult.status,
        "ok",
        `Expected ok for ${JSON.stringify(doc)}`
      );
      if (expected < 0) {
        // AUD-L-01: Negative sign is preserved in amountResult (never flipped positive),
        // while legacy.data.amount rejects negative ordinary invoice amounts as null.
        assert.equal(
          res.amountResult.value?.amountMinor,
          Math.round(expected * 100),
          `Expected signed minor units ${expected * 100} for ${JSON.stringify(doc)}`
        );
        assert.equal(
          res.legacy.data.amount,
          null,
          `Expected null legacy invoice amount for negative ${JSON.stringify(doc)}`
        );
        assert.ok(
          res.legacy.warnings.some((w) => /negative/i.test(w)),
          `Expected negative-amount warning for ${JSON.stringify(doc)}`
        );
      } else {
        assert.equal(
          res.legacy.data.amount,
          expected,
          `Expected ${expected} for ${JSON.stringify(doc)}`
        );
      }
    }
  });

  it("rejects malformed signs, unlabeled suffixes, ambiguous hyphen separators, conflicting totals, non-total labels, and identifier false positives", () => {
    const rejectedDocs = [
      // H1: Reject trailing qualifiers, units, currency codes, and lowercase prose suffixes
      "INR 5,000 usd",
      "INR 5,000 eur",
      "Rs. 5,000 credit",
      "Rs. 5,000 debit",
      "Rs. 5,000 minus",
      "Rs. 5,000 negative",
      "Rs. 5,000 refund",
      "Rs. 5,000 reversed",
      "Rs. 5,000 less discount",
      "Rs. 5,000 including penalty",
      "Rs. 5,000 per unit",
      "Rs. 5,000 each",
      "Rs. 5,000 approx.",
      "Rs. 5,000 extra",
      "Rs. 5,000 pending",
      "Rs. 5,000 rejected",
      // H2: Prose-preceded parenthesized expressions must never invert to negative
      "Equivalent in usd: (INR 41,500)",
      "Dollar equivalent (INR 41,500)",
      "Approx. value (INR 5,000)",
      "Taxable value (INR 5,000)",
      "Net equivalent (Rs. 5,000)",
      // Additional low-severity & R1 genuine conflict cases
      "Item: A, ₹500",
      "Rs. 5,000; Total: ₹6,000",
      "Pay Rs. 6,000\nTotal Amount: ₹5,000",
      // R2: Bare document numbers after document-type prefixes are never amounts
      "Tax Invoice: 2027",
      "Commercial Invoice: 4521",
      "Proforma Invoice: 1234",
      "Tax Invoice: ₹5,000\nGrand Total: ₹6,000",
      // Malformed / double / mixed signs & Unicode dash variants (‒, ―, －, ﹣)
      "Invoice Amount: --5000",
      "Invoice Amount: +-5000",
      "Invoice Amount: -INR -5,000",
      "Invoice Amount: (-5000)",
      "Invoice Amount: -(5000)",
      "Invoice Amount: -5000)",
      "Invoice Amount: \u22125000",
      "Invoice Amount: \u20135000",
      "Invoice Amount: \u20125000",
      "Invoice Amount: \u20155000",
      "Invoice Amount: \uFF0D5000",
      "Invoice Amount: \uFE635000",
      "Invoice Amount: 5,000.00-",
      "- -INR 5,000",
      "+ -INR 5,000",
      "- (INR 5,000)",
      "--INR 5,000",
      "+-INR 5,000",
      "-INR -5,000",
      "(-INR 5,000)",
      "-(INR 5,000)",
      "INR 5,000-",
      "INR \u22125,000",
      "\u2212 ₹5,000",
      "\u2013 INR 5,000",
      "\u2012 ₹5,000",
      "\u2015 ₹5,000",
      "\uFF0D5000",
      "\uFE635000",
      "Rs. 5,000\u2012",
      "Rs. 5,000\uFF0D",
      // Labeled & unlabeled trailing markers, CR/DR, unsupported ISO currencies, parens, /- parity
      "Invoice Amount: Rs. 5,000/-",
      "Rs. 5,000/-",
      "INR 5,000/-",
      "₹5,000/-",
      "Invoice Amount: Rs. 5,000 CR",
      "Rs. 5,000 CR",
      "INR 5,000 DR",
      "Rs. 5,000 (CR)",
      "Rs. 5,000 USD",
      "Rs. 5,000 CHF",
      "Rs. 5,000 CNY",
      "Rs. 5,000 NZD",
      "Rs. 5,000 SEK",
      "Rs. 5,000 SAR",
      "Rs. 5,000 HKD",
      "CHF 5,000",
      "Rs. 5,000 (USD)",
      "Rs. 5,000 (Rs. -9,999)",
      "Rs. 5,000 (invalid)",
      "Rs. 5,000; actually -5000",
      "Rs. 5,000 incl. 1000 penalty",
      "Rs. 5,000)",
      "Rs. 5,000 (",
      "Rs. 5,000\u2212",
      // Foreign currency equivalents must never become negative INR
      "USD 500 (INR 41,500)",
      "Invoice Amount: USD 500 (INR 41,500)",
      "EUR 100 (Rs. 9,000)",
      // Ambiguous labeled hyphen separators
      "Amount - 5000",
      "Total Amount - ₹5,000",
      "Grand Total - INR 5,000",
      "Amount - -5000",
      // Meaningful / conflicting annotations must not be stripped
      "Invoice Amount: 5000 (USD)",
      "Invoice Amount: 5000 (CR)",
      "Invoice Amount: 5000 (Rs. -9,999)",
      "Invoice Amount: 5000; actually -5000",
      "Invoice Amount: 5000 incl. 1000 penalty",
      "Invoice Amount: -5000 (invalid)",
      "Invoice Amount: USD 5000",
      "Invoice Amount: 5000 USD",
      "Invoice Amount: .",
      // Conflicting primary totals, primary/secondary conflict, and repeated/multiple unlabeled conflicts
      "Invoice Amount: 5000\nGrand Total: 6000",
      "Total Amount: ₹5,000\nPayable: ₹3,000",
      "Grand Total: ₹5,000\nAmount: ₹4,000",
      "INR 4,000 and INR 5,000",
      "₹4,000 | ₹5,000",
      "Item A ₹1,000\nItem B ₹1,000",
      "Item A ₹1,000 and Item B ₹1,000",
      "₹1,000\n₹1,000",
      // Invalid / non-total labels & headers without amounts & identifiers
      "Unpayable: 5000",
      "Discount Amount: ₹500",
      "Tax Amount: ₹900",
      "Paid Amount: ₹1,000",
      "Previous Balance: ₹2,000",
      "Credit Note: ₹500",
      "Debit Note: ₹500",
      "Shipping: ₹200",
      "Freight: ₹200",
      "Round Off: ₹5",
      "Refund: ₹500",
      "Opening Balance: ₹2,000",
      "Closing Balance: ₹2,000",
      "Advance: ₹1,000",
      "Paid: ₹1,000",
      "Discount: ₹500",
      "Tax: ₹900",
      "GST: ₹900",
      "Total Items: 12",
      "Total Qty: 50",
      "Total Tax: ₹900",
      "Total Discount: ₹200",
      "Invoice No: INV-2027-01 | Date: 2027-03-01 | PO: PO-2027-88",
      "Invoice: INV-2027-01 | Payment Terms: Net-30 | Due Date: 2027-03-31 | PO: PO-2027-88 | Notes: ref 2027",
      "orders 5000",
      "vendors 100",
      "INR-2027-001",
      "RS-2027-001",
      "INV-INR-2027-001",
      "Ref: INR - 2027 - 001",
      "Ref: RS - 2027 - 001",
      "INR - 2027 - 001",
      "RS - 2027 - 001",
      "Rs. .",
      "Payable Rs. ... upon verification",
    ];

    for (const doc of rejectedDocs) {
      const res = parseInvoiceStructured(doc);
      assert.notEqual(
        res.amountResult.status,
        "ok",
        `Expected non-ok for ${JSON.stringify(doc)}`
      );
      assert.equal(
        res.legacy.data.amount,
        null,
        `Expected null amount for ${JSON.stringify(doc)}`
      );
    }

    // Explicitly verify ambiguous status on hyphen-separated label, primary/secondary conflict, and repeated unlabeled amounts
    assert.equal(
      parseInvoiceStructured("Amount - 5000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Total Amount - ₹5,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Invoice Amount: 5000\nGrand Total: 6000").amountResult
        .status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Total Amount: ₹5,000\nPayable: ₹3,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("INR 4,000 and INR 5,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Item A ₹1,000\nItem B ₹1,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Rs. 5,000; Total: ₹6,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Pay Rs. 6,000\nTotal Amount: ₹5,000").amountResult.status,
      "ambiguous"
    );
    assert.equal(
      parseInvoiceStructured("Tax Invoice: ₹5,000\nGrand Total: ₹6,000").amountResult
        .status,
      "ambiguous"
    );
    // Round 5 LOW edge-case regressions
    const r5RefWithTotal = parseInvoiceStructured(
      "Tax Invoice: INR-2027-001\nGrand Total: ₹5,000"
    );
    assert.equal(r5RefWithTotal.amountResult.status, "ok");
    assert.equal(r5RefWithTotal.legacy.data.amount, 5000);

    const r5CompetingPhrase = parseInvoiceStructured(
      "Please pay Rs. 6,000\nTotal Amount: ₹5,000"
    );
    assert.equal(r5CompetingPhrase.amountResult.status, "ambiguous");
  });
});
