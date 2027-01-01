import type { DuplicateMatch } from "./duplicateDetection.ts";
import { isActiveFinancialInvoice } from "./invoicePolicy.ts";
import type { PoMatchResult } from "./poMatching.ts";
import type {
  DiscrepancyCategory,
  DiscrepancySeverity,
  Invoice,
  InvoiceLineItem,
} from "./types.ts";

export interface DetectedDiscrepancy {
  category: DiscrepancyCategory;
  severity: DiscrepancySeverity;
  title: string;
  explanation: string;
  expectedValue?: string;
  actualValue?: string;
}

function toPaise(n: number): number {
  return Math.round(n * 100);
}

function fromPaise(p: number): number {
  return p / 100;
}

function round2(n: number): number {
  return fromPaise(toPaise(n));
}

function normalizeDesc(val: string): string {
  return val
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
}

/**
 * Precision-safe invoice & GST math validator (BUG-13).
 * Uses integer paise arithmetic and supports BOTH tax-inclusive line totals
 * and tax-exclusive line totals combined with header-level GST (CGST/SGST/IGST),
 * other charges, discounts, and round-off — eliminating false positives when
 * pre-tax line totals are compared against a GST-inclusive grand total.
 */
export function validateInvoiceMath(params: {
  lineItems?: InvoiceLineItem[];
  subtotal?: number | null;
  taxAmount?: number | null;
  cgstAmount?: number | null;
  sgstAmount?: number | null;
  igstAmount?: number | null;
  otherCharges?: number | null;
  roundOff?: number | null;
  discountAmount?: number | null;
  grandTotal: number;
}): DetectedDiscrepancy[] {
  const issues: DetectedDiscrepancy[] = [];
  const items = params.lineItems ?? [];

  // Low #18: Explicitly flag non-finite or non-positive grand total instead of skipping silently
  if (!Number.isFinite(params.grandTotal) || params.grandTotal <= 0) {
    issues.push({
      category: "math_error",
      severity: "high",
      title: "Invalid invoice grand total",
      explanation: `Invoice grand total (${String(params.grandTotal)}) is not a valid positive finite number.`,
      expectedValue: "> 0.00",
      actualValue: String(params.grandTotal),
    });
    return issues;
  }

  const grandTotalPaise = toPaise(params.grandTotal);
  const discPaise =
    typeof params.discountAmount === "number" && Number.isFinite(params.discountAmount)
      ? toPaise(params.discountAmount)
      : 0;
  const otherChargesPaise =
    typeof params.otherCharges === "number" && Number.isFinite(params.otherCharges)
      ? toPaise(params.otherCharges)
      : 0;
  const roundOffPaise =
    typeof params.roundOff === "number" && Number.isFinite(params.roundOff)
      ? toPaise(params.roundOff)
      : 0;

  const hasComponentGst =
    (typeof params.cgstAmount === "number" && Number.isFinite(params.cgstAmount)) ||
    (typeof params.sgstAmount === "number" && Number.isFinite(params.sgstAmount)) ||
    (typeof params.igstAmount === "number" && Number.isFinite(params.igstAmount));

  const componentGstPaise =
    (typeof params.cgstAmount === "number" && Number.isFinite(params.cgstAmount)
      ? toPaise(params.cgstAmount)
      : 0) +
    (typeof params.sgstAmount === "number" && Number.isFinite(params.sgstAmount)
      ? toPaise(params.sgstAmount)
      : 0) +
    (typeof params.igstAmount === "number" && Number.isFinite(params.igstAmount)
      ? toPaise(params.igstAmount)
      : 0);

  const hasExplicitTaxAmount =
    typeof params.taxAmount === "number" && Number.isFinite(params.taxAmount);
  const taxPaise = hasExplicitTaxAmount
    ? toPaise(params.taxAmount!)
    : hasComponentGst
      ? componentGstPaise
      : 0;

  // Cross-check CGST+SGST+IGST against header taxAmount when both are supplied
  if (
    hasExplicitTaxAmount &&
    hasComponentGst &&
    Math.abs(componentGstPaise - taxPaise) > 200
  ) {
    issues.push({
      category: "tax_mismatch",
      severity: "high",
      title: "GST component breakdown differs from header tax total",
      explanation: `CGST + SGST + IGST totals ₹${fromPaise(componentGstPaise).toLocaleString("en-IN")}, which differs from header tax amount ₹${fromPaise(taxPaise).toLocaleString("en-IN")}.`,
      expectedValue: fromPaise(componentGstPaise).toFixed(2),
      actualValue: fromPaise(taxPaise).toFixed(2),
    });
  }

  let computedTaxablePaise = 0;
  let computedTaxFromLinesPaise = 0;
  let sumLineTotalsPaise = 0;
  let exclusiveLineCount = 0;
  let inclusiveLineCount = 0;

  for (const item of items) {
    const basePaise = Math.round(item.quantity * item.unit_price * 100);
    const lineDiscPaise = toPaise(item.discount_amount ?? 0);
    const taxablePaise = Math.max(0, basePaise - lineDiscPaise);
    const expectedTaxPaise = Math.round((taxablePaise * (item.tax_rate ?? 0)) / 100);
    const expectedInclusivePaise = taxablePaise + expectedTaxPaise;
    const actualLinePaise = toPaise(Number(item.line_total));

    computedTaxablePaise += taxablePaise;
    computedTaxFromLinesPaise += expectedTaxPaise;
    sumLineTotalsPaise += actualLinePaise;

    const matchesInclusive = Math.abs(expectedInclusivePaise - actualLinePaise) <= 150;
    const matchesExclusive = Math.abs(taxablePaise - actualLinePaise) <= 150;

    if (matchesInclusive && !matchesExclusive) {
      inclusiveLineCount++;
    } else if (matchesExclusive && !matchesInclusive) {
      exclusiveLineCount++;
    } else if (matchesInclusive && matchesExclusive) {
      // Zero-tax line item fits both models identically
      inclusiveLineCount++;
      exclusiveLineCount++;
    } else {
      issues.push({
        category: "math_error",
        severity: "medium",
        title: `Line #${item.line_number} arithmetic mismatch`,
        explanation: `Line "${item.description}" computes to ₹${fromPaise(expectedInclusivePaise).toLocaleString("en-IN")} tax-inclusive (or ₹${fromPaise(taxablePaise).toLocaleString("en-IN")} pre-tax), but shows ₹${fromPaise(actualLinePaise).toLocaleString("en-IN")}.`,
        expectedValue: fromPaise(expectedInclusivePaise).toFixed(2),
        actualValue: fromPaise(actualLinePaise).toFixed(2),
      });
    }
  }

  const headerSubtotalProvided =
    typeof params.subtotal === "number" &&
    Number.isFinite(params.subtotal) &&
    params.subtotal >= 0;
  const headerSubtotalPaise = headerSubtotalProvided ? toPaise(params.subtotal!) : null;

  // Determine whether the invoice line totals are pre-tax (exclusive) or tax-inclusive
  const linesAreExclusive =
    items.length > 0 &&
    (Math.abs(
      sumLineTotalsPaise +
        taxPaise +
        otherChargesPaise +
        roundOffPaise -
        discPaise -
        grandTotalPaise
    ) <= 200 ||
      (headerSubtotalPaise !== null &&
        Math.abs(sumLineTotalsPaise - headerSubtotalPaise) <= 200 &&
        (taxPaise > 0 ||
          otherChargesPaise > 0 ||
          exclusiveLineCount > inclusiveLineCount)));

  const linesAreInclusive =
    items.length > 0 &&
    Math.abs(
      sumLineTotalsPaise + otherChargesPaise + roundOffPaise - discPaise - grandTotalPaise
    ) <= 200;

  if (items.length > 0 && !linesAreInclusive && !linesAreExclusive) {
    const expectedFromLines =
      exclusiveLineCount > inclusiveLineCount
        ? sumLineTotalsPaise + taxPaise + otherChargesPaise + roundOffPaise - discPaise
        : sumLineTotalsPaise + otherChargesPaise + roundOffPaise - discPaise;
    issues.push({
      category: "math_error",
      severity: "high",
      title: "Line-item sum differs from invoice total",
      explanation: `Sum of line items (₹${fromPaise(sumLineTotalsPaise).toLocaleString("en-IN")}) with other charges ₹${fromPaise(otherChargesPaise).toLocaleString("en-IN")}, round-off ₹${fromPaise(roundOffPaise).toLocaleString("en-IN")}, and discount ₹${fromPaise(discPaise).toLocaleString("en-IN")} does not reconcile with header invoice total (₹${fromPaise(grandTotalPaise).toLocaleString("en-IN")}).`,
      expectedValue: fromPaise(expectedFromLines).toFixed(2),
      actualValue: fromPaise(grandTotalPaise).toFixed(2),
    });
  }

  if (headerSubtotalPaise !== null) {
    const headerExpectedPaise =
      headerSubtotalPaise + taxPaise + otherChargesPaise + roundOffPaise - discPaise;
    if (Math.abs(headerExpectedPaise - grandTotalPaise) > 200) {
      issues.push({
        category: "tax_mismatch",
        severity: "high",
        title:
          "Subtotal + Tax + Charges + Round-off − Discount does not equal Invoice Total",
        explanation: `Header breakdown ₹${fromPaise(headerSubtotalPaise).toLocaleString("en-IN")} + tax ₹${fromPaise(taxPaise).toLocaleString("en-IN")} + charges ₹${fromPaise(otherChargesPaise).toLocaleString("en-IN")} + round-off ₹${fromPaise(roundOffPaise).toLocaleString("en-IN")} − discount ₹${fromPaise(discPaise).toLocaleString("en-IN")} = ₹${fromPaise(headerExpectedPaise).toLocaleString("en-IN")}, which disagrees with billed total ₹${fromPaise(grandTotalPaise).toLocaleString("en-IN")}.`,
        expectedValue: fromPaise(headerExpectedPaise).toFixed(2),
        actualValue: fromPaise(grandTotalPaise).toFixed(2),
      });
    }

    if (items.length > 0 && Math.abs(computedTaxablePaise - headerSubtotalPaise) > 200) {
      issues.push({
        category: "math_error",
        severity: "medium",
        title: "Line-item taxable value differs from header subtotal",
        explanation: `Taxable line sum ₹${fromPaise(computedTaxablePaise).toLocaleString("en-IN")} differs from header subtotal ₹${fromPaise(headerSubtotalPaise).toLocaleString("en-IN")}.`,
        expectedValue: fromPaise(computedTaxablePaise).toFixed(2),
        actualValue: fromPaise(headerSubtotalPaise).toFixed(2),
      });
    }

    // Low #20 / D4: Check line-item tax sum against explicit taxAmount OR component GST.
    // Support pre-tax header discounts cleanly so proportional GST after a pre-tax
    // discount does not trigger a false-positive mismatch.
    if (
      items.length > 0 &&
      (hasExplicitTaxAmount || hasComponentGst) &&
      computedTaxFromLinesPaise > 0
    ) {
      const postDiscountTaxPaise =
        discPaise > 0 && computedTaxablePaise > 0 && discPaise < computedTaxablePaise
          ? Math.round(
              (computedTaxFromLinesPaise * (computedTaxablePaise - discPaise)) /
                computedTaxablePaise
            )
          : computedTaxFromLinesPaise;
      const matchesUndiscountedTax =
        Math.abs(computedTaxFromLinesPaise - taxPaise) <= 200;
      const matchesPostDiscountTax = Math.abs(postDiscountTaxPaise - taxPaise) <= 200;
      if (!matchesUndiscountedTax && !matchesPostDiscountTax) {
        issues.push({
          category: "tax_mismatch",
          severity: "medium",
          title: "Line-item tax sum differs from header tax amount",
          explanation: `Sum of line GST rates computes ₹${fromPaise(computedTaxFromLinesPaise).toLocaleString("en-IN")}${discPaise > 0 ? ` (or ₹${fromPaise(postDiscountTaxPaise).toLocaleString("en-IN")} after pre-tax discount)` : ""}, while header tax amount is ₹${fromPaise(taxPaise).toLocaleString("en-IN")}.`,
          expectedValue: fromPaise(
            discPaise > 0 ? postDiscountTaxPaise : computedTaxFromLinesPaise
          ).toFixed(2),
          actualValue: fromPaise(taxPaise).toFixed(2),
        });
      }
    }
  }

  return issues;
}

export function detectVendorPriceAnomalies(params: {
  invoice: Pick<Invoice, "id" | "vendor_id">;
  lineItems: InvoiceLineItem[];
  historicalInvoices: Invoice[];
  thresholdPercent?: number;
}): DetectedDiscrepancy[] {
  const thresholdPct = params.thresholdPercent ?? 15;
  const issues: DetectedDiscrepancy[] = [];
  if (params.lineItems.length === 0) return issues;

  const historicalLines = params.historicalInvoices
    .filter(
      (inv) =>
        isActiveFinancialInvoice(inv) &&
        inv.id !== params.invoice.id &&
        inv.vendor_id === params.invoice.vendor_id
    )
    .flatMap((inv) => inv.line_items ?? []);

  if (historicalLines.length === 0) return issues;

  for (const line of params.lineItems) {
    const priorMatches = historicalLines.filter((h) => {
      if (line.sku && h.sku) {
        return line.sku.trim().toLowerCase() === h.sku.trim().toLowerCase();
      }
      return normalizeDesc(h.description) === normalizeDesc(line.description);
    });

    if (priorMatches.length === 0) continue;
    const avgRate =
      priorMatches.reduce((sum, p) => sum + Number(p.unit_price), 0) /
      priorMatches.length;
    if (avgRate <= 0) continue;

    const pctDiff = ((Number(line.unit_price) - avgRate) / avgRate) * 100;
    if (pctDiff >= thresholdPct) {
      issues.push({
        category: "price_anomaly",
        severity: pctDiff >= 30 ? "high" : "medium",
        title: `Unusual unit price spike on "${line.description}" (+${pctDiff.toFixed(1)}%)`,
        explanation: `Current billed rate ₹${Number(line.unit_price).toLocaleString("en-IN")} is ${pctDiff.toFixed(1)}% above this supplier's historical average of ₹${round2(avgRate).toLocaleString("en-IN")}.`,
        expectedValue: round2(avgRate).toFixed(2),
        actualValue: Number(line.unit_price).toFixed(2),
      });
    }
  }

  return issues;
}

export function evaluateInvoiceDiscrepancies(params: {
  invoice: Invoice;
  poMatch?: PoMatchResult | null;
  duplicateMatches?: DuplicateMatch[];
  historicalInvoices?: Invoice[];
}): DetectedDiscrepancy[] {
  const { invoice } = params;
  const findings: DetectedDiscrepancy[] = [];

  findings.push(
    ...validateInvoiceMath({
      lineItems: invoice.line_items,
      subtotal: invoice.subtotal,
      taxAmount: invoice.tax_amount,
      cgstAmount: invoice.cgst_amount,
      sgstAmount: invoice.sgst_amount,
      igstAmount: invoice.igst_amount,
      otherCharges: invoice.other_charges,
      roundOff: invoice.round_off,
      discountAmount: invoice.discount_amount,
      grandTotal: Number(invoice.amount),
    })
  );

  if (params.poMatch && params.poMatch.findings.length > 0) {
    for (const f of params.poMatch.findings) {
      findings.push({
        category: "po_mismatch",
        severity: f.severity,
        title: `PO Mismatch: ${f.code.replace(/_/g, " ")}`,
        explanation: f.message,
        expectedValue: f.expectedValue,
        actualValue: f.actualValue,
      });
    }
  }

  if (params.duplicateMatches && params.duplicateMatches.length > 0) {
    for (const d of params.duplicateMatches) {
      findings.push({
        category: "duplicate_invoice",
        severity: d.confidence >= 0.9 ? "critical" : "high",
        title: `Potential duplicate of ${d.existingInvoice.invoice_number}`,
        explanation: d.reasons.join(" "),
        expectedValue: "Unique invoice",
        actualValue: d.existingInvoice.invoice_number,
      });
    }
  }

  if (
    invoice.has_written_agreement &&
    invoice.agreed_credit_days > 45 &&
    invoice.vendor?.is_43bh_eligible
  ) {
    findings.push({
      category: "credit_term_conflict",
      severity: "medium",
      title: `Contractual Net-${invoice.agreed_credit_days} overridden to 45d`,
      explanation: `Vendor contract mentions ${invoice.agreed_credit_days} credit days, which Section 15 MSMED Act overrides down to 45 days for tax-deductible Micro/Small MSE settlement.`,
      expectedValue: "<= 45 days (Sec. 15 ceiling)",
      actualValue: `${invoice.agreed_credit_days} days`,
    });
  }

  if (
    invoice.vendor &&
    invoice.vendor.enterprise_tier !== "Medium" &&
    invoice.vendor.enterprise_tier !== "Unregistered" &&
    invoice.vendor.supplier_eligibility_status === "Pending_Verification"
  ) {
    findings.push({
      category: "udyam_compliance",
      severity: "medium",
      title: "Udyam portal verification pending",
      explanation: `Supplier "${invoice.vendor.name}" has not yet been confirmed on the official Udyam portal. Confirm Udyam enterprise tier & NIC activity before relying on tax exemption or priority.`,
      expectedValue: "Verified Udyam status",
      actualValue: invoice.vendor.supplier_eligibility_status,
    });
  }

  if (invoice.line_items && invoice.line_items.length > 0 && params.historicalInvoices) {
    findings.push(
      ...detectVendorPriceAnomalies({
        invoice,
        lineItems: invoice.line_items,
        historicalInvoices: params.historicalInvoices,
      })
    );
  }

  return findings;
}
