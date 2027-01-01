import type { InvoiceLineItem, PoLineItem } from "./types.ts";
import type { Receipt } from "./decisionSupport.ts";

export type CommittedMatchStatus = "Matched" | "Partially Matched" | "Mismatch";

export interface ThreeWayMatchAllocation {
  id: string;
  company_id: string;
  invoice_id: string;
  po_id: string;
  po_line_id: string | null;
  invoice_line_id: string | null;
  receipt_id: string;
  line_sku: string | null;
  unit: string | null;
  allocated_qty: number;
  unit_price: number;
  tax_rate: number;
  match_status: CommittedMatchStatus;
  rule_version: string;
  match_version: number;
  request_id: string | null;
  created_by: string | null;
  created_at: string;
}

export function normalizeMatchSku(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

export function normalizeMatchUnit(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toUpperCase();
}

function qty4(n: number): number {
  return Math.round(Number(n) * 10000) / 10000;
}

export function summarizeAllocationQuantities(params: {
  receipt: Pick<Receipt, "id" | "accepted">;
  invoiceLine: Pick<InvoiceLineItem, "id" | "quantity">;
  allocations: ThreeWayMatchAllocation[];
}) {
  const { receipt, invoiceLine, allocations } = params;
  const receiptAccepted = qty4(Number(receipt.accepted) || 0);
  const receiptAllocated = qty4(
    allocations
      .filter((a) => a.receipt_id === receipt.id)
      .reduce((sum, a) => sum + (Number(a.allocated_qty) || 0), 0)
  );
  const receiptRemaining = Math.max(0, qty4(receiptAccepted - receiptAllocated));

  const invoiceLineQty = qty4(Number(invoiceLine.quantity) || 0);
  const invoiceLineAllocated = qty4(
    allocations
      .filter((a) => a.invoice_line_id === invoiceLine.id)
      .reduce((sum, a) => sum + (Number(a.allocated_qty) || 0), 0)
  );
  const invoiceLineRemaining = Math.max(0, qty4(invoiceLineQty - invoiceLineAllocated));

  return {
    receiptAccepted,
    receiptAllocated,
    receiptRemaining,
    invoiceLineQty,
    invoiceLineAllocated,
    invoiceLineRemaining,
    maxAllocatable: Math.min(receiptRemaining, invoiceLineRemaining),
  };
}

export function deriveAllocationStatus(params: {
  invoiceLine: Pick<InvoiceLineItem, "quantity" | "unit_price" | "tax_rate">;
  poLine: Pick<PoLineItem, "unit_price" | "tax_rate">;
  previouslyAllocatedOnLine: number;
  allocatedQty: number;
}): CommittedMatchStatus {
  const { invoiceLine, poLine, previouslyAllocatedOnLine, allocatedQty } = params;
  const priceMatches = Number(invoiceLine.unit_price) === Number(poLine.unit_price);
  const taxMatches = Number(invoiceLine.tax_rate ?? 0) === Number(poLine.tax_rate ?? 0);
  if (!priceMatches || !taxMatches) {
    return "Mismatch";
  }
  const totalAfter = qty4(previouslyAllocatedOnLine + allocatedQty);
  return totalAfter >= qty4(Number(invoiceLine.quantity))
    ? "Matched"
    : "Partially Matched";
}

export interface AllocationRpcParams {
  p_company_id: string;
  p_invoice_id: string;
  p_po_id: string;
  p_receipt_id: string;
  p_line_sku: string;
  p_unit: string;
  p_allocated_qty: number;
  p_unit_price: number;
  p_tax_rate: number;
  p_match_status: CommittedMatchStatus;
  p_match_version: number;
  p_request_id: string;
  p_invoice_line_id: string;
}

export function buildAllocationRpcPayload(params: {
  companyId: string;
  invoiceId: string;
  poId: string;
  receiptId: string;
  invoiceLine: Pick<
    InvoiceLineItem,
    "id" | "sku" | "unit" | "quantity" | "unit_price" | "tax_rate"
  >;
  poLine: Pick<PoLineItem, "sku" | "unit" | "unit_price" | "tax_rate">;
  allocatedQty: number;
  matchStatus: CommittedMatchStatus;
  matchVersion: number;
  requestId: string;
}): AllocationRpcParams {
  return {
    p_company_id: params.companyId,
    p_invoice_id: params.invoiceId,
    p_po_id: params.poId,
    p_receipt_id: params.receiptId,
    p_line_sku: normalizeMatchSku(params.poLine.sku ?? params.invoiceLine.sku),
    p_unit: normalizeMatchUnit(params.poLine.unit ?? params.invoiceLine.unit),
    p_allocated_qty: qty4(params.allocatedQty),
    p_unit_price: Number(params.invoiceLine.unit_price),
    p_tax_rate: Number(params.invoiceLine.tax_rate ?? 0),
    p_match_status: params.matchStatus,
    p_match_version: Math.max(1, Math.floor(params.matchVersion)),
    p_request_id: params.requestId,
    p_invoice_line_id: params.invoiceLine.id,
  };
}
