import { isSameCompanyAndVendor } from "./invoicePolicy.ts";
import type {
  Invoice,
  InvoiceLineItem,
  PoLineItem,
  PoMatchStatus,
  PurchaseOrder,
} from "./types.ts";

export interface PoMatchFinding {
  code:
    | "company_mismatch"
    | "vendor_mismatch"
    | "po_number_mismatch"
    | "currency_mismatch"
    | "amount_mismatch"
    | "credit_term_mismatch"
    | "line_quantity_mismatch"
    | "line_rate_mismatch"
    | "unmatched_invoice_line"
    | "missing_po_lines";
  severity: "low" | "medium" | "high";
  message: string;
  expectedValue?: string;
  actualValue?: string;
}

export interface PoMatchResult {
  status: PoMatchStatus;
  score: number;
  totalVariance: number;
  findings: PoMatchFinding[];
  summary: string;
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Suggests a Purchase Order ONLY within the verified vendor scope.
 * Never matches across different vendors, even if po_number matches,
 * and returns null when vendor identity is missing or matches are ambiguous.
 */
export function suggestPurchaseOrderForInvoice(
  invoice: Pick<Invoice, "vendor_id" | "po_number" | "amount"> & {
    company_id?: string | null;
    vendorName?: string | null;
    vendor?: { name?: string | null } | null;
  },
  purchaseOrders: PurchaseOrder[]
): PurchaseOrder | null {
  const invCompanyId = (invoice.company_id ?? "").trim();
  const activePos = purchaseOrders.filter(
    (po) => po.status !== "Cancelled" && (!invCompanyId || po.company_id === invCompanyId)
  );
  const normVendorName = normalizeText(invoice.vendorName ?? invoice.vendor?.name ?? "");

  let vendorScopedPos: PurchaseOrder[] = [];
  if (invoice.vendor_id && invoice.vendor_id.trim()) {
    vendorScopedPos = activePos.filter((po) =>
      invCompanyId
        ? isSameCompanyAndVendor(invoice, po)
        : po.vendor_id === invoice.vendor_id
    );
  } else {
    // F-05: Vendor ID missing — never auto-select a PO using vendor name alone
    return null;
  }
  void normVendorName;

  if (vendorScopedPos.length === 0) return null;

  const normPo = normalizeText(invoice.po_number);
  if (normPo) {
    const byNumber = vendorScopedPos.filter(
      (po) => normalizeText(po.po_number) === normPo
    );
    return byNumber.length === 1 ? byNumber[0] : null;
  }

  const byAmount = vendorScopedPos.filter(
    (po) => Math.abs(Number(po.total_amount) - Number(invoice.amount)) <= 1
  );
  return byAmount.length === 1 ? byAmount[0] : null;
}

export function matchInvoiceToPurchaseOrder(params: {
  invoice: Pick<
    Invoice,
    | "vendor_id"
    | "po_number"
    | "amount"
    | "agreed_credit_days"
    | "has_written_agreement"
    | "currency"
  > & {
    company_id?: string | null;
    vendor?: { name?: string | null } | null;
    vendorName?: string | null;
  };
  purchaseOrder: PurchaseOrder | null;
  poLineItems?: PoLineItem[];
  invoiceLineItems?: InvoiceLineItem[];
  tolerancePercent?: number;
}): PoMatchResult {
  const { invoice, purchaseOrder } = params;
  if (!purchaseOrder) {
    return {
      status: "unmatched",
      score: 0,
      totalVariance: 0,
      findings: [],
      summary: "No linked Purchase Order selected for this invoice.",
    };
  }

  const tolerancePct = params.tolerancePercent ?? 0.5;
  const findings: PoMatchFinding[] = [];

  const invCompanyId = (invoice.company_id ?? "").trim();
  const poCompanyId = (purchaseOrder.company_id ?? "").trim();
  if (invCompanyId && poCompanyId && invCompanyId !== poCompanyId) {
    findings.push({
      code: "company_mismatch",
      severity: "high",
      message: "Invoice company does not match the linked Purchase Order company.",
      expectedValue: poCompanyId,
      actualValue: invCompanyId,
    });
  }

  const invVendorId = invoice.vendor_id?.trim() ?? "";
  const invVendorName = normalizeText(invoice.vendor?.name ?? invoice.vendorName ?? "");
  const poVendorName = normalizeText(purchaseOrder.vendor?.name ?? "");

  if (invVendorId) {
    if (invVendorId !== purchaseOrder.vendor_id) {
      findings.push({
        code: "vendor_mismatch",
        severity: "high",
        message: "Invoice vendor does not match the linked Purchase Order supplier.",
        expectedValue: purchaseOrder.vendor?.name ?? purchaseOrder.vendor_id,
        actualValue: invoice.vendor?.name ?? invVendorId,
      });
    }
  } else if (invVendorName && poVendorName) {
    if (invVendorName !== poVendorName) {
      findings.push({
        code: "vendor_mismatch",
        severity: "high",
        message: `Invoice supplier "${invoice.vendor?.name ?? invoice.vendorName}" does not match PO supplier "${purchaseOrder.vendor?.name}".`,
        expectedValue: purchaseOrder.vendor?.name ?? purchaseOrder.vendor_id,
        actualValue: invoice.vendor?.name ?? invoice.vendorName ?? "Unknown",
      });
    }
  } else {
    findings.push({
      code: "vendor_mismatch",
      severity: "high",
      message: "Invoice vendor identity is missing; cannot verify PO vendor ownership.",
      expectedValue: purchaseOrder.vendor?.name ?? purchaseOrder.vendor_id,
      actualValue: "Missing vendor identity",
    });
  }

  if (
    invoice.po_number &&
    normalizeText(invoice.po_number) !== normalizeText(purchaseOrder.po_number)
  ) {
    findings.push({
      code: "po_number_mismatch",
      severity: "medium",
      message: `Invoice references PO ${invoice.po_number}, while linked PO is ${purchaseOrder.po_number}.`,
      expectedValue: purchaseOrder.po_number,
      actualValue: invoice.po_number,
    });
  }

  const invCurrency = (invoice.currency || "INR").toUpperCase();
  const poCurrency = (purchaseOrder.currency || "INR").toUpperCase();
  if (invCurrency !== poCurrency) {
    findings.push({
      code: "currency_mismatch",
      severity: "high",
      message: `Currency mismatch between PO (${poCurrency}) and Invoice (${invCurrency}).`,
      expectedValue: poCurrency,
      actualValue: invCurrency,
    });
  }

  const poTotal = Number(purchaseOrder.total_amount);
  const invTotal = Number(invoice.amount);
  const totalVariance = round2(invTotal - poTotal);
  const allowedVariance = Math.max(1, (poTotal * tolerancePct) / 100);

  if (Math.abs(totalVariance) > allowedVariance) {
    findings.push({
      code: "amount_mismatch",
      severity: Math.abs(totalVariance) > poTotal * 0.05 ? "high" : "medium",
      message:
        totalVariance > 0
          ? `Invoice exceeds PO total by ₹${Math.abs(totalVariance).toLocaleString("en-IN")}.`
          : `Invoice is lower than PO total by ₹${Math.abs(totalVariance).toLocaleString("en-IN")}.`,
      expectedValue: poTotal.toFixed(2),
      actualValue: invTotal.toFixed(2),
    });
  }

  if (
    purchaseOrder.agreed_credit_days !== null &&
    invoice.agreed_credit_days !== purchaseOrder.agreed_credit_days
  ) {
    findings.push({
      code: "credit_term_mismatch",
      severity: "low",
      message: `Credit days differ between PO (${purchaseOrder.agreed_credit_days}d) and Invoice (${invoice.agreed_credit_days}d). Statutory Sec. 15 cap remains 45d.`,
      expectedValue: String(purchaseOrder.agreed_credit_days),
      actualValue: String(invoice.agreed_credit_days),
    });
  }

  const poLines = params.poLineItems ?? [];
  const invLines = params.invoiceLineItems ?? [];

  if (poLines.length > 0 && invLines.length > 0) {
    const groupedByPoLine = new Map<
      string,
      { poLine: PoLineItem; lines: InvoiceLineItem[] }
    >();
    const unmatchedLines: InvoiceLineItem[] = [];

    for (const invLine of invLines) {
      const match = poLines.find((pl) => {
        if (pl.sku && invLine.sku) {
          return normalizeText(pl.sku) === normalizeText(invLine.sku);
        }
        return normalizeText(pl.description) === normalizeText(invLine.description);
      });

      if (!match) {
        unmatchedLines.push(invLine);
        continue;
      }

      const bucket = groupedByPoLine.get(match.id) ?? { poLine: match, lines: [] };
      bucket.lines.push(invLine);
      groupedByPoLine.set(match.id, bucket);
    }

    for (const invLine of unmatchedLines) {
      findings.push({
        code: "unmatched_invoice_line",
        severity: "medium",
        message: `Invoice line "${invLine.description}" is not present on PO ${purchaseOrder.po_number}.`,
        expectedValue: "Line present on PO",
        actualValue: invLine.description,
      });
    }

    // Aggregate quantities across multiple invoice lines mapping to the same PO line (F-13.C)
    for (const { poLine, lines } of groupedByPoLine.values()) {
      const totalBilledQty = lines.reduce((sum, l) => sum + Number(l.quantity), 0);
      if (Math.abs(totalBilledQty - Number(poLine.quantity)) > 0.001) {
        findings.push({
          code: "line_quantity_mismatch",
          severity: totalBilledQty > Number(poLine.quantity) ? "high" : "low",
          message: `Line "${poLine.description}" aggregated quantity billed (${totalBilledQty}) differs from PO quantity (${poLine.quantity}).`,
          expectedValue: String(poLine.quantity),
          actualValue: String(totalBilledQty),
        });
      }

      for (const l of lines) {
        const rateDiff = Math.abs(Number(l.unit_price) - Number(poLine.unit_price));
        const allowedRateDiff = Math.max(1, Number(poLine.unit_price) * 0.01);
        if (rateDiff > allowedRateDiff) {
          findings.push({
            code: "line_rate_mismatch",
            severity: "high",
            message: `Line "${l.description}" unit price (${l.unit_price}) differs from PO unit price (${poLine.unit_price}).`,
            expectedValue: String(poLine.unit_price),
            actualValue: String(l.unit_price),
          });
        }
      }
    }
  } else if (poLines.length === 0 && invLines.length > 0) {
    findings.push({
      code: "missing_po_lines",
      severity: "low",
      message: `PO ${purchaseOrder.po_number} has no structured line items; header-level match only.`,
    });
  }

  const hasOwnershipError = findings.some(
    (f) => f.code === "company_mismatch" || f.code === "vendor_mismatch"
  );
  const hasHigh = findings.some((f) => f.severity === "high");
  const hasMedium = findings.some((f) => f.severity === "medium");
  const hasAnyWarning = findings.length > 0;

  const status: PoMatchStatus =
    hasOwnershipError || hasHigh
      ? "mismatch"
      : hasMedium || hasAnyWarning
        ? "partial_mismatch"
        : "matched";

  const penalty = findings.reduce(
    (sum, f) => sum + (f.severity === "high" ? 35 : f.severity === "medium" ? 20 : 8),
    0
  );
  const score = hasOwnershipError ? 0 : Math.max(0, 100 - penalty);

  const summary =
    status === "matched"
      ? `Matched cleanly against PO ${purchaseOrder.po_number} (₹${poTotal.toLocaleString("en-IN")}).`
      : `${findings.length} PO discrepancy finding(s) detected against PO ${purchaseOrder.po_number}.`;

  return {
    status,
    score,
    totalVariance,
    findings,
    summary,
  };
}

export type DerivedPoLifecycleStatus =
  "Cancelled" | "Open" | "Variance Review" | "Partially Billed" | "Fully Billed";

/**
 * Derives Purchase Order lifecycle status dynamically from linked active invoices
 * and verified totals instead of trusting stale seeded status strings (BUG-17).
 */
export function derivePurchaseOrderLifecycleStatus(params: {
  po: Pick<PurchaseOrder, "status" | "total_amount">;
  linkedActiveCount: number;
  billedTotal: number;
  hasMismatch: boolean;
}): DerivedPoLifecycleStatus {
  const { po, linkedActiveCount, billedTotal, hasMismatch } = params;
  if (po.status === "Cancelled") return "Cancelled";
  if (linkedActiveCount === 0) return "Open";
  if (hasMismatch) return "Variance Review";
  const poTotal = Number(po.total_amount) || 0;
  if (Math.abs(billedTotal - poTotal) <= 1 || billedTotal > poTotal) {
    return "Fully Billed";
  }
  return "Partially Billed";
}
