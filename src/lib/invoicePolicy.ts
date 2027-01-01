import type { DuplicateStatus, Invoice, PurchaseOrder, Vendor } from "./types.ts";

export const DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG =
  "Confirmed duplicate — financial actions blocked.";

export const CROSS_VENDOR_PO_LINK_ERROR_MSG =
  "Cross-vendor PO linking blocked: invoice vendor and company must match the Purchase Order.";

function normalizePoText(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Canonical duplicate check.
 * Only an explicit `"confirmed_duplicate"` status is treated as a confirmed duplicate.
 * `null`, `undefined`, `"none"`, `"suspected"`, and `"confirmed_distinct"` return `false`.
 */
export function isConfirmedDuplicate(
  invoice: Pick<Invoice, "duplicate_status"> | null | undefined
): boolean {
  return Boolean(invoice && invoice.duplicate_status === "confirmed_duplicate");
}

/**
 * Distinguishes unconfirmed suspected duplicates from confirmed duplicates.
 */
export function isSuspectedDuplicate(
  invoice: Pick<Invoice, "duplicate_status"> | null | undefined
): boolean {
  return Boolean(invoice && invoice.duplicate_status === "suspected");
}

/**
 * Duplicate review queue membership (F-08).
 * Includes ONLY `"suspected"` and `"confirmed_duplicate"`.
 * Excludes `"confirmed_distinct"`, `"none"`, `null`, and `undefined`.
 */
export function isInDuplicateReviewQueue(
  invoice: Pick<Invoice, "duplicate_status"> | null | undefined
): boolean {
  return Boolean(
    invoice &&
    (invoice.duplicate_status === "suspected" ||
      invoice.duplicate_status === "confirmed_duplicate")
  );
}

/**
 * Returns `true` for invoices eligible to participate in active operational
 * financial calculations (billed, paid, outstanding, overdue, tax exposure, PO totals).
 * Legacy rows with `undefined` / `null` / `"none"`, `"suspected"`, and
 * `"confirmed_distinct"` remain active until explicitly confirmed as duplicate.
 */
export function isActiveFinancialInvoice(
  invoice: Pick<Invoice, "duplicate_status"> | null | undefined
): boolean {
  return Boolean(invoice) && !isConfirmedDuplicate(invoice);
}

/**
 * Canonical payable-eligibility check (acyclic; caller supplies computed `outstandingAmount`).
 * Confirmed duplicates, Paid invoices, Disputed invoices, and zero-balance invoices
 * are never actionable payables.
 */
export function isActionablePayable(
  invoice:
    | (Pick<Invoice, "duplicate_status" | "status"> & {
        outstandingAmount?: number;
        amount?: number;
        paid_amount?: number;
      })
    | null
    | undefined,
  outstandingAmountOverride?: number
): boolean {
  if (!invoice || !isActiveFinancialInvoice(invoice)) return false;
  if (invoice.status === "Paid" || invoice.status === "Disputed") return false;
  const remaining =
    outstandingAmountOverride !== undefined
      ? outstandingAmountOverride
      : invoice.outstandingAmount !== undefined
        ? invoice.outstandingAmount
        : Math.max(0, (Number(invoice.amount) || 0) - (Number(invoice.paid_amount) || 0));
  return remaining > 0;
}

/**
 * Guards operational financial mutations (payment, settlement, defect objection)
 * against confirmed duplicate invoices.
 */
export function assertInvoiceFinancialMutationAllowed(
  invoice: Pick<Invoice, "duplicate_status"> | null | undefined,
  actionLabel: string
): void {
  if (isConfirmedDuplicate(invoice)) {
    throw new Error(`${DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG} (${actionLabel})`);
  }
}

/**
 * Clear label for UI and CSV audit exports.
 */
export function getDuplicateDisplayLabel(
  status: DuplicateStatus | string | null | undefined
): string {
  if (status === "confirmed_duplicate") return "CONFIRMED DUPLICATE";
  if (status === "suspected") return "SUSPECTED DUPLICATE";
  if (status === "confirmed_distinct") return "CONFIRMED DISTINCT";
  return "none";
}

/**
 * Strict tenant + supplier ownership check for Invoice <-> Purchase Order relationships.
 * Requires non-empty matching `company_id` AND non-empty matching `vendor_id`.
 */
export function isSameCompanyAndVendor(
  invoice: { company_id?: string | null; vendor_id?: string | null } | null | undefined,
  po: { company_id?: string | null; vendor_id?: string | null } | null | undefined
): boolean {
  if (!invoice || !po) return false;
  const invComp = (invoice.company_id ?? "").trim();
  const poComp = (po.company_id ?? "").trim();
  const invVend = (invoice.vendor_id ?? "").trim();
  const poVend = (po.vendor_id ?? "").trim();
  if (!invComp || !poComp || !invVend || !poVend) return false;
  return invComp === poComp && invVend === poVend;
}

/**
 * Finds the unique Purchase Order belonging to the SAME company and vendor as `invoice`.
 * Never resolves across different companies or vendors even if `po_number` matches.
 */
export function findScopedPurchaseOrderForInvoice(
  invoice: Pick<Invoice, "company_id" | "vendor_id" | "po_id" | "po_number">,
  purchaseOrders: PurchaseOrder[]
): PurchaseOrder | null {
  if (invoice.po_id) {
    const byId = purchaseOrders.find(
      (po) => po.id === invoice.po_id && isSameCompanyAndVendor(invoice, po)
    );
    return byId ?? null;
  }

  const normPo = normalizePoText(invoice.po_number);
  if (!normPo) return null;

  const matches = purchaseOrders.filter(
    (po) =>
      isSameCompanyAndVendor(invoice, po) && normalizePoText(po.po_number) === normPo
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Returns `true` only when `invoice` is linked to `po` within the same company & vendor.
 * Used for active PO billing totals and matching scores — never matches by `po_number` alone.
 */
export function isInvoiceLinkedToPoScoped(
  invoice: Pick<Invoice, "company_id" | "vendor_id" | "po_id" | "po_number">,
  po: Pick<PurchaseOrder, "id" | "company_id" | "vendor_id" | "po_number">
): boolean {
  if (!isSameCompanyAndVendor(invoice, po)) return false;
  if (invoice.po_id) {
    return invoice.po_id === po.id;
  }
  const normInvPo = normalizePoText(invoice.po_number);
  const normPo = normalizePoText(po.po_number);
  return Boolean(normInvPo && normPo && normInvPo === normPo);
}

export type VendorResolutionResult =
  | { status: "matched"; vendor: Vendor; matches: Vendor[] }
  | { status: "ambiguous"; vendor: null; matches: Vendor[] }
  | { status: "unmatched"; vendor: null; matches: [] };

/**
 * Deterministic company-scoped vendor resolution (F-05).
 * Mirrors `create_invoice_bundle_atomic`:
 * - Matches strictly within `companyId`.
 * - Matches normalized `udyam_number` (when non-empty) OR lowercased trimmed `name`.
 * - Orders deterministically by `(created_at ASC, id ASC)`.
 * - Returns `ambiguous` when more than one vendor row matches so callers never
 *   auto-link a Purchase Order using an ambiguous identity.
 */
export function resolveCompanyVendorDeterministic(params: {
  companyId: string | null | undefined;
  vendorName: string | null | undefined;
  udyamNumber?: string | null | undefined;
  vendors: Vendor[];
}): VendorResolutionResult {
  const companyId = (params.companyId ?? "").trim();
  if (!companyId) {
    return { status: "unmatched", vendor: null, matches: [] };
  }

  const normUdyam = (params.udyamNumber ?? "").trim().toUpperCase() || null;
  const normName = (params.vendorName ?? "").trim().toLowerCase();
  if (!normUdyam && !normName) {
    return { status: "unmatched", vendor: null, matches: [] };
  }

  const matches = params.vendors
    .filter((v) => {
      if (v.company_id !== companyId) return false;
      const vUdyam = (v.udyam_number ?? "").trim().toUpperCase() || null;
      const vName = (v.name ?? "").trim().toLowerCase();
      return Boolean(
        (normUdyam && vUdyam && vUdyam === normUdyam) ||
        (normName && vName && vName === normName)
      );
    })
    .sort((a, b) => {
      // L-05: Chronological comparison matching PostgreSQL timestamptz ordering
      const ta = Date.parse(a.created_at ?? "");
      const tb = Date.parse(b.created_at ?? "");
      if (Number.isFinite(ta) && Number.isFinite(tb)) {
        if (ta !== tb) return ta - tb;
      } else {
        const ca = a.created_at ?? "";
        const cb = b.created_at ?? "";
        if (ca !== cb) return ca < cb ? -1 : 1;
      }
      if (a.id === b.id) return 0;
      return a.id < b.id ? -1 : 1;
    });

  if (matches.length === 0) {
    return { status: "unmatched", vendor: null, matches: [] };
  }
  if (matches.length > 1) {
    return { status: "ambiguous", vendor: null, matches };
  }
  return { status: "matched", vendor: matches[0], matches };
}
