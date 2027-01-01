import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeGroqPayload } from "../extractSanitizer.ts";

describe("extractSanitizer", () => {
  it("falls back to deterministic rules when Groq returns Unknown tier/activity or drops Net-90 terms", () => {
    const rawText = `
      Purchase Order PO-2027-90
      Supplier: Kaveri Industrial Packaging
      Category: Small Enterprise | Activity: Service
      Udyam: UDYAM-MH-26-0091420
      Invoice No: KIP-2027-108
      Delivery Date: 2027-02-13
      Payment Terms: Net-90 days
      Total Amount: ₹6,50,000
    `;

    const res = sanitizeGroqPayload(
      {
        vendor_name: "Kaveri Industrial Packaging",
        udyam_number: "udyam-mh-26-0091420",
        enterprise_tier: "Unknown",
        activity_type: "Unknown",
        invoice_number: "KIP-2027-108",
        amount: "6,50,000",
        delivery_date: "2027-02-13",
        has_written_agreement: false,
        agreed_credit_days: 0,
      },
      rawText
    );

    assert.equal(res.source, "groq");
    assert.equal(res.data.udyam_number, "UDYAM-MH-26-0091420");
    assert.equal(res.data.udyam_format_valid, true);
    assert.equal(res.data.enterprise_tier, "Small");
    assert.equal(res.data.activity_type, "Service");
    assert.equal(res.data.has_written_agreement, true);
    assert.equal(res.data.agreed_credit_days, 90);
    assert.equal(res.data.amount, 650000);
  });

  it("warns when Udyam syntax is malformed and preserves explicit Groq tier", () => {
    const res = sanitizeGroqPayload(
      {
        vendor_name: "Local Traders Co",
        udyam_number: "UDYAM-BAD-123",
        enterprise_tier: "Micro",
        activity_type: "Trader",
        invoice_number: "LT-01",
        amount: 45000,
        delivery_date: "2027-03-01",
      },
      "Vendor: Local Traders Co"
    );

    assert.equal(res.data.udyam_format_valid, false);
    assert.equal(res.data.enterprise_tier, "Micro");
    assert.equal(res.data.activity_type, "Trader");
    assert.equal(res.data.agreed_credit_days, null);
    assert.ok(res.warnings.some((w) => w.includes("failed format check")));
  });

  it("preserves explicit 0 credit days and propagates null when credit term is missing", () => {
    const withZero = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "TC-01",
        amount: "1,000.00",
        delivery_date: "2027-03-01",
        agreed_credit_days: 0,
      },
      "Vendor: Test Co\nAmount: ₹1,000.00"
    );
    assert.equal(withZero.data.agreed_credit_days, 0);
    assert.equal(withZero.data.amount, 1000);

    const withMissing = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "TC-02",
        amount: "1.234,56",
        delivery_date: "03/04/2027",
      },
      "Purchase Order\nVendor: Test Co"
    );
    assert.equal(withMissing.data.agreed_credit_days, null);
    assert.equal(withMissing.data.amount, null);
    assert.equal(withMissing.data.delivery_date, null);
  });

  it("does not allow Groq to override explicit verbal/unwritten order to has_written_agreement=true", () => {
    const res = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "VB-01",
        amount: 50000,
        delivery_date: "2027-03-01",
        has_written_agreement: true,
        agreed_credit_days: 45,
      },
      "Verbal Order\nVendor: Test Co\nInvoice No: VB-01\nAmount: ₹50,000\nDelivery Date: 2027-03-01"
    );
    assert.equal(res.data.has_written_agreement, false);
    assert.equal(res.data.agreed_credit_days, null);
  });

  it("does not allow Groq true or false to override parser null when no explicit agreement evidence exists", () => {
    const baseText =
      "Vendor: Test Co\nInvoice No: N-01\nAmount: ₹50,000\nDelivery Date: 2027-03-01\nPayment Terms: Net-30";

    const groqFalse = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "N-01",
        amount: 50000,
        delivery_date: "2027-03-01",
        has_written_agreement: false,
        agreed_credit_days: 30,
      },
      baseText
    );
    assert.equal(groqFalse.data.has_written_agreement, null);

    const groqTrue = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "N-01",
        amount: 50000,
        delivery_date: "2027-03-01",
        has_written_agreement: true,
        agreed_credit_days: 30,
      },
      baseText
    );
    assert.equal(groqTrue.data.has_written_agreement, null);
  });

  it("(F-13.E) rejects null/empty numeric line-item fields instead of coercing to zero while preserving explicit 0", () => {
    const res = sanitizeGroqPayload(
      {
        vendor_name: "Precision Gears",
        invoice_number: "PG-101",
        amount: 1000,
        delivery_date: "2027-03-01",
        line_items: [
          {
            description: "Null Price Line",
            quantity: 5,
            unit_price: null,
            line_total: "",
          },
          {
            description: "Empty Total Line",
            quantity: 2,
            unit_price: 500,
            line_total: "   ",
          },
          {
            description: "Free Replacement Sample",
            quantity: 1,
            unit_price: 0,
            discount_amount: 0,
            tax_rate: 0,
            line_total: 0,
          },
        ],
      },
      "Supplier: Precision Gears\nInvoice No: PG-101\nAmount: ₹1,000\nDelivery Date: 2027-03-01"
    );

    assert.equal(res.data.line_items?.length, 1);
    assert.equal(res.data.line_items?.[0]?.description, "Free Replacement Sample");
    assert.equal(res.data.line_items?.[0]?.unit_price, 0);
    assert.equal(res.data.line_items?.[0]?.line_total, 0);
  });
});
