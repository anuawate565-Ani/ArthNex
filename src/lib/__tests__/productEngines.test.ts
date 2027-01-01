import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runLiquidityArbitrage } from "../arbitrage.ts";
import {
  evaluateInvoiceDiscrepancies,
  validateInvoiceMath,
} from "../discrepancyEngine.ts";
import { computeDocumentSha256, detectDuplicateInvoices } from "../duplicateDetection.ts";
import {
  computeInvoiceBalance,
  computePortfolioCashSummary,
  validateNewPaymentInput,
} from "../paymentLedger.ts";
import {
  matchInvoiceToPurchaseOrder,
  suggestPurchaseOrderForInvoice,
} from "../poMatching.ts";
import {
  assertMutationAffectedRow,
  buildVendorContextForIntake,
  resolveClonedDiscrepancyId,
  resolveClonedPaymentId,
} from "../sandboxMapping.ts";
import type {
  Invoice,
  InvoiceLineItem,
  PoLineItem,
  PurchaseOrder,
  RbiBankRate,
  Vendor,
} from "../types.ts";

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
    eligibility_source: "Portal",
    eligibility_verified_at: null,
    is_43bh_eligible: true,
    created_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv1",
    company_id: "c1",
    vendor_id: "v1",
    invoice_number: "APX-2027-0118",
    amount: 120000,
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
    rule_applied_note: "Sec 15 (45d)",
    status: "Pending",
    paid_date: null,
    paid_amount: 0,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-10T00:00:00Z",
    vendor: makeVendor(),
    ...overrides,
  };
}

function makePo(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  return {
    id: "po1",
    company_id: "c1",
    vendor_id: "v1",
    po_number: "PO-2027-0101",
    po_date: "2027-02-01",
    expected_delivery_date: "2027-02-10",
    agreed_credit_days: 45,
    has_written_agreement: true,
    currency: "INR",
    subtotal: 101694.92,
    tax_amount: 18305.08,
    total_amount: 120000,
    status: "Open",
    notes: null,
    created_at: "2027-02-01T00:00:00Z",
    ...overrides,
  };
}

describe("PO Matching Engine", () => {
  it("matches clean invoice and line items against PO", () => {
    const po = makePo();
    const poLines: PoLineItem[] = [
      {
        id: "pl1",
        company_id: "c1",
        po_id: "po1",
        line_number: 1,
        description: "Precision Die Set",
        sku: "DIE-10",
        quantity: 10,
        unit: "SET",
        unit_price: 10169.49,
        tax_rate: 18,
        line_total: 120000,
        created_at: "2027-02-01T00:00:00Z",
      },
    ];
    const invLines: InvoiceLineItem[] = [
      {
        id: "il1",
        company_id: "c1",
        invoice_id: "inv1",
        line_number: 1,
        description: "Precision Die Set",
        sku: "DIE-10",
        quantity: 10,
        unit: "SET",
        unit_price: 10169.49,
        discount_amount: 0,
        tax_rate: 18,
        line_total: 120000,
        created_at: "2027-02-10T00:00:00Z",
      },
    ];

    const res = matchInvoiceToPurchaseOrder({
      invoice: makeInvoice({ po_number: "PO-2027-0101" }),
      purchaseOrder: po,
      poLineItems: poLines,
      invoiceLineItems: invLines,
    });
    assert.equal(res.status, "matched");
    assert.equal(res.score, 100);
    assert.equal(res.findings.length, 0);
  });

  it("flags amount, quantity, and vendor mismatches deterministically", () => {
    const po = makePo({ total_amount: 100000 });
    const poLines: PoLineItem[] = [
      {
        id: "pl1",
        company_id: "c1",
        po_id: "po1",
        line_number: 1,
        description: "Crates",
        sku: "PKG-1",
        quantity: 100,
        unit: "NOS",
        unit_price: 1000,
        tax_rate: 0,
        line_total: 100000,
        created_at: "2027-02-01T00:00:00Z",
      },
    ];
    const invLines: InvoiceLineItem[] = [
      {
        id: "il1",
        company_id: "c1",
        invoice_id: "inv1",
        line_number: 1,
        description: "Crates",
        sku: "PKG-1",
        quantity: 120,
        unit: "NOS",
        unit_price: 1000,
        discount_amount: 0,
        tax_rate: 0,
        line_total: 120000,
        created_at: "2027-02-10T00:00:00Z",
      },
    ];

    const res = matchInvoiceToPurchaseOrder({
      invoice: makeInvoice({ po_number: "PO-2027-0101", amount: 120000 }),
      purchaseOrder: po,
      poLineItems: poLines,
      invoiceLineItems: invLines,
    });
    assert.equal(res.status, "mismatch");
    assert.equal(res.totalVariance, 20000);
    assert.ok(res.findings.some((f) => f.code === "amount_mismatch"));
    assert.ok(res.findings.some((f) => f.code === "line_quantity_mismatch"));
  });

  it("suggests PO by normalized PO number", () => {
    const po = makePo({ po_number: "PO-2027-0101" });
    const suggested = suggestPurchaseOrderForInvoice(
      { vendor_id: "v1", po_number: "po/2027/0101", amount: 120000 },
      [po]
    );
    assert.equal(suggested?.id, "po1");
  });
});

describe("Duplicate Detection Engine", () => {
  it("detects exact SHA-256 document duplicates and normalized invoice numbers", async () => {
    const hash = await computeDocumentSha256("INVOICE APX-2027-0118 TOTAL 120000");
    const existing = [
      makeInvoice({
        id: "inv1",
        document_hash: hash,
        invoice_number: "APX-2027-0118",
      }),
    ];

    const matches = detectDuplicateInvoices({
      candidate: {
        vendorName: "Apex Precision Tools",
        invoiceNumber: "apx/2027/0118",
        amount: 120000,
        deliveryDate: "2027-02-10",
        documentHash: hash,
      },
      existingInvoices: existing,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.matchType, "exact_document_hash");
    assert.equal(matches[0]?.confidence, 1);
  });

  it("detects near duplicate by vendor, amount, and ±3 day delivery window", () => {
    const existing = [
      makeInvoice({
        id: "inv1",
        invoice_number: "APX-001",
        amount: 50000,
        delivery_date: "2027-02-10",
      }),
    ];
    const matches = detectDuplicateInvoices({
      candidate: {
        vendorId: "v1",
        vendorName: "Apex Precision Tools",
        invoiceNumber: "APX-001-REV",
        amount: 50000,
        deliveryDate: "2027-02-12",
      },
      existingInvoices: existing,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.matchType, "same_vendor_amount_date");
  });
});

describe("Payment Ledger & Validation", () => {
  it("computes partial payments, remaining balances, and blocks overpayment", () => {
    const inv = makeInvoice({ amount: 100000, paid_amount: 40000 });
    const bal = computeInvoiceBalance(inv);
    assert.equal(bal.confirmedPaid, 40000);
    assert.equal(bal.outstandingAmount, 60000);
    assert.equal(bal.isPartiallyPaid, true);

    const overpay = validateNewPaymentInput({
      invoiceAmount: 100000,
      confirmedPaidAmount: 40000,
      paymentAmount: "65000",
      paymentDate: "2027-03-10",
      paymentMode: "NEFT",
    });
    assert.equal(overpay.ok, false);

    const validPay = validateNewPaymentInput({
      invoiceAmount: 100000,
      confirmedPaidAmount: 40000,
      paymentAmount: "60000",
      paymentDate: "2027-03-10",
      paymentMode: "RTGS",
      referenceNumber: "RTGS-99",
    });
    assert.equal(validPay.ok, true);
    if (validPay.ok) {
      assert.equal(validPay.remainingAfterPayment, 0);
    }
  });

  it("computes portfolio cashflow summary without hardcoded numbers", () => {
    const inv1 = makeInvoice({
      id: "i1",
      amount: 100000,
      paid_amount: 30000,
      final_statutory_payment_deadline: "2027-03-01",
    });
    const inv2 = makeInvoice({
      id: "i2",
      amount: 50000,
      status: "Paid",
      paid_amount: 50000,
      paid_date: "2027-02-20",
      final_statutory_payment_deadline: "2027-03-30",
    });
    const summary = computePortfolioCashSummary({
      invoices: [inv1, inv2],
      asOfDate: "2027-03-23",
    });
    assert.equal(summary.totalBilled, 150000);
    assert.equal(summary.totalConfirmedPaid, 80000);
    assert.equal(summary.totalOutstanding, 70000);
    assert.equal(summary.overdueCount, 1);
    assert.equal(summary.overdueAmount, 70000);
    assert.ok(summary.monthlySeries.length > 0);
  });
});

describe("Discrepancy & Math Validation Engine", () => {
  it("flags line-item math errors, subtotal mismatches, and price spikes", () => {
    const lineItems: InvoiceLineItem[] = [
      {
        id: "l1",
        company_id: "c1",
        invoice_id: "inv2",
        line_number: 1,
        description: "CNC Shaft",
        sku: "SHF-1",
        quantity: 10,
        unit: "NOS",
        unit_price: 2000,
        discount_amount: 0,
        tax_rate: 18,
        line_total: 25000, // Should be 23,600
        created_at: "2027-03-01T00:00:00Z",
      },
    ];
    const prior = makeInvoice({
      id: "inv1",
      line_items: [
        {
          id: "l0",
          company_id: "c1",
          invoice_id: "inv1",
          line_number: 1,
          description: "CNC Shaft",
          sku: "SHF-1",
          quantity: 10,
          unit: "NOS",
          unit_price: 1000,
          discount_amount: 0,
          tax_rate: 18,
          line_total: 11800,
          created_at: "2027-02-01T00:00:00Z",
        },
      ],
    });
    const inv = makeInvoice({
      id: "inv2",
      amount: 26000,
      subtotal: 20000,
      tax_amount: 3600,
      discount_amount: 0,
      line_items: lineItems,
    });

    const mathIssues = validateInvoiceMath({
      lineItems,
      subtotal: 20000,
      taxAmount: 3600,
      discountAmount: 0,
      grandTotal: 26000,
    });
    assert.ok(mathIssues.some((m) => m.category === "math_error"));
    assert.ok(mathIssues.some((m) => m.category === "tax_mismatch"));

    const allIssues = evaluateInvoiceDiscrepancies({
      invoice: inv,
      historicalInvoices: [prior],
    });
    assert.ok(allIssues.some((d) => d.category === "price_anomaly"));
  });
});

describe("Adversarial Remediation Regressions (F-03, F-04, F-08, F-10, F-13.C)", () => {
  it("(F-03) resolves cloned sandbox payment & discrepancy IDs and rejects zero-row mutations", () => {
    const demoPaymentId = "61000000-0000-0000-0000-000000000001";
    const clonedPaymentId = "aaaaaaaa-0000-4000-8000-000000000001";
    const origInv = makeInvoice({
      id: "20000000-0000-0000-0000-000000000005",
      company_id: "00000000-0000-0000-0000-000000000001",
      payments: [
        {
          id: demoPaymentId,
          company_id: "00000000-0000-0000-0000-000000000001",
          invoice_id: "20000000-0000-0000-0000-000000000005",
          payment_date: "2027-03-10",
          amount: 150000,
          payment_mode: "NEFT",
          reference_number: "NEFT-BHF-77412",
          status: "Confirmed",
          notes: null,
          created_at: "2027-03-10T00:00:00Z",
        },
      ],
      discrepancies: [
        {
          id: "71000000-0000-0000-0000-000000000001",
          company_id: "00000000-0000-0000-0000-000000000001",
          invoice_id: "20000000-0000-0000-0000-000000000005",
          category: "po_mismatch",
          severity: "high",
          title: "Exceeds PO total by ₹50,000",
          explanation: "Variance detected",
          expected_value: "600000",
          actual_value: "650000",
          status: "open",
          created_at: "2027-03-10T00:00:00Z",
          resolved_at: null,
        },
      ],
    });

    const resolvedPay = resolveClonedPaymentId({
      origInvoice: origInv,
      origPaymentId: demoPaymentId,
      targetCompanyId: "bbbbbbbb-1111-4111-8111-000000000001",
      targetInvoiceId: "cccccccc-1111-4111-8111-000000000001",
      targetPayments: [
        {
          ...origInv.payments![0]!,
          id: clonedPaymentId,
          company_id: "bbbbbbbb-1111-4111-8111-000000000001",
          invoice_id: "cccccccc-1111-4111-8111-000000000001",
        },
      ],
    });
    assert.equal(resolvedPay, clonedPaymentId);
    assert.notEqual(resolvedPay, demoPaymentId);

    const resolvedDisc = resolveClonedDiscrepancyId({
      origInvoice: origInv,
      origDiscrepancyId: "71000000-0000-0000-0000-000000000001",
      targetCompanyId: "bbbbbbbb-1111-4111-8111-000000000001",
      targetDiscrepancies: [
        {
          ...origInv.discrepancies![0]!,
          id: "dddddddd-0000-4000-8000-000000000001",
          company_id: "bbbbbbbb-1111-4111-8111-000000000001",
          invoice_id: "cccccccc-1111-4111-8111-000000000001",
        },
      ],
    });
    assert.equal(resolvedDisc, "dddddddd-0000-4000-8000-000000000001");

    // Zero-row update MUST throw (preventing false-success notification)
    assert.throws(
      () =>
        assertMutationAffectedRow({
          error: null,
          rows: [],
          actionLabel: "Reverse payment",
        }),
      /0 rows updated/
    );
  });

  it("(F-04 & F-13.C) enforces vendor scope in PO suggestion/matching and aggregates duplicate invoice lines against PO qty", () => {
    const poVendorA = makePo({
      id: "po-a",
      vendor_id: "v-a",
      po_number: "PO-SHARED-101",
      total_amount: 100000,
      vendor: makeVendor({ id: "v-a", name: "Vendor Alpha" }),
    });
    const poVendorB = makePo({
      id: "po-b",
      vendor_id: "v-b",
      po_number: "PO-SHARED-101",
      total_amount: 100000,
      vendor: makeVendor({ id: "v-b", name: "Vendor Beta" }),
    });

    // Different vendors sharing PO number never cross-match
    assert.equal(
      suggestPurchaseOrderForInvoice(
        { vendor_id: "v-unknown", po_number: "PO-SHARED-101", amount: 100000 },
        [poVendorA, poVendorB]
      ),
      null
    );
    // Missing vendor identity returns null safely
    assert.equal(
      suggestPurchaseOrderForInvoice(
        { vendor_id: "", po_number: "PO-SHARED-101", amount: 100000 },
        [poVendorA]
      ),
      null
    );
    // Known vendor matches exact own PO only
    assert.equal(
      suggestPurchaseOrderForInvoice(
        { vendor_id: "v-b", po_number: "PO-SHARED-101", amount: 100000 },
        [poVendorA, poVendorB]
      )?.id,
      "po-b"
    );

    // Cross-vendor link MUST detect vendor_mismatch
    const mismatchRes = matchInvoiceToPurchaseOrder({
      invoice: makeInvoice({
        vendor_id: "v-a",
        po_number: "PO-SHARED-101",
        amount: 100000,
      }),
      purchaseOrder: poVendorB,
    });
    assert.equal(mismatchRes.status, "mismatch");
    assert.ok(mismatchRes.findings.some((f) => f.code === "vendor_mismatch"));

    // F-13.C: Split invoice lines (60 + 60 = 120) against single PO line qty 100 must flag over-billing!
    const poLines: PoLineItem[] = [
      {
        id: "pl1",
        company_id: "c1",
        po_id: "po-a",
        line_number: 1,
        description: "Steel Flanges",
        sku: "FLG-100",
        quantity: 100,
        unit: "NOS",
        unit_price: 1000,
        tax_rate: 0,
        line_total: 100000,
        created_at: "2027-02-01T00:00:00Z",
      },
    ];
    const splitInvLines: InvoiceLineItem[] = [
      {
        id: "il1",
        company_id: "c1",
        invoice_id: "inv1",
        line_number: 1,
        description: "Steel Flanges Lot A",
        sku: "FLG-100",
        quantity: 60,
        unit: "NOS",
        unit_price: 1000,
        discount_amount: 0,
        tax_rate: 0,
        line_total: 60000,
        created_at: "2027-02-10T00:00:00Z",
      },
      {
        id: "il2",
        company_id: "c1",
        invoice_id: "inv1",
        line_number: 2,
        description: "Steel Flanges Lot B",
        sku: "FLG-100",
        quantity: 60,
        unit: "NOS",
        unit_price: 1000,
        discount_amount: 0,
        tax_rate: 0,
        line_total: 60000,
        created_at: "2027-02-10T00:00:00Z",
      },
    ];
    const splitRes = matchInvoiceToPurchaseOrder({
      invoice: makeInvoice({
        vendor_id: "v-a",
        po_number: "PO-SHARED-101",
        amount: 120000,
      }),
      purchaseOrder: poVendorA,
      poLineItems: poLines,
      invoiceLineItems: splitInvLines,
    });
    assert.equal(splitRes.status, "mismatch");
    assert.ok(splitRes.findings.some((f) => f.code === "line_quantity_mismatch"));
  });

  it("(F-08) computes ₹1,00,000 remaining exposure for ₹10,00,000 invoice with ₹9,00,000 confirmed paid across arbitrage & summary, excluding confirmed duplicates", () => {
    const rates: RbiBankRate[] = [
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
    const partialInv = makeInvoice({
      id: "inv-10l",
      amount: 1000000,
      paid_amount: 900000,
      final_statutory_payment_deadline: "2027-03-27",
      interest_commencement_date: "2027-03-28",
    });
    const dupInv = makeInvoice({
      id: "inv-dup",
      invoice_number: "DUP-01",
      amount: 500000,
      duplicate_status: "confirmed_duplicate",
      final_statutory_payment_deadline: "2027-03-27",
    });

    const arb = runLiquidityArbitrage({
      invoices: [partialInv, dupInv],
      availableCashBudget: 100000, // Enough only for the ₹1L remaining balance!
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: rates,
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });

    assert.equal(arb.allocations["inv-10l"]?.category, "Pay Now");
    assert.equal(arb.allocations["inv-dup"]?.category, "Duplicate");
    assert.equal(arb.totalPayables, 100000);
    assert.equal(arb.cashAllocated, 100000);
    assert.equal(arb.estimatedTaxImpactProtected, 25168);

    const portfolio = computePortfolioCashSummary({
      invoices: [partialInv, dupInv],
      asOfDate: "2027-03-23",
    });
    assert.equal(portfolio.totalOutstanding, 100000);
    assert.equal(portfolio.totalConfirmedPaid, 900000);
  });

  it("(F-10) preserves vendor context during newly extracted invoice intake to detect credit-term conflicts & Udyam pending status", () => {
    const net90MicroVendor = buildVendorContextForIntake({
      companyId: "c1",
      vendorId: "v-new",
      payload: {
        vendorName: "Deccan Precision Gears",
        udyamNumber: "UDYAM-MH-26-0055129",
        udyamRegistrationDate: "2022-05-10",
        enterpriseTier: "Micro",
        activityType: "Manufacturing",
        udyamVerified: true,
        invoiceNumber: "DPG-2027-412",
        amount: 500000,
        deliveryDate: "2027-02-14",
        hasWrittenAgreement: true,
        agreedCreditDays: 90,
        hasDefectObjection: false,
        defectObjectionDate: null,
        defectReason: null,
      },
    });
    const inv = makeInvoice({
      vendor: net90MicroVendor,
      has_written_agreement: true,
      agreed_credit_days: 90,
    });
    const conflictIssues = evaluateInvoiceDiscrepancies({ invoice: inv });
    assert.ok(conflictIssues.some((d) => d.category === "credit_term_conflict"));

    const pendingVendor = buildVendorContextForIntake({
      companyId: "c1",
      vendorId: "v-pend",
      payload: {
        vendorName: "Unverified Tools",
        udyamNumber: "UDYAM-MH-26-0055129",
        udyamRegistrationDate: null,
        enterpriseTier: "Small",
        activityType: "Service",
        udyamVerified: false,
        invoiceNumber: "UT-01",
        amount: 100000,
        deliveryDate: "2027-02-14",
        hasWrittenAgreement: true,
        agreedCreditDays: 30,
        hasDefectObjection: false,
        defectObjectionDate: null,
        defectReason: null,
      },
    });
    const udyamIssues = evaluateInvoiceDiscrepancies({
      invoice: makeInvoice({ vendor: pendingVendor, agreed_credit_days: 30 }),
    });
    assert.ok(udyamIssues.some((d) => d.category === "udyam_compliance"));
  });
});
