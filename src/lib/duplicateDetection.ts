import { isConfirmedDuplicate } from "./invoicePolicy.ts";
import type { Invoice } from "./types.ts";

export type DuplicateMatchReason =
  | "exact_document_hash"
  | "same_vendor_invoice_number"
  | "similar_invoice_number_amount"
  | "same_vendor_amount_date";

export interface DuplicateCandidateInput {
  id?: string;
  vendorId?: string;
  vendorName: string;
  invoiceNumber: string;
  amount: number;
  deliveryDate: string;
  documentHash?: string | null;
}

export interface DuplicateMatch {
  existingInvoice: Invoice;
  matchType: DuplicateMatchReason;
  confidence: number;
  reasons: string[];
}

export function normalizeDuplicateText(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export async function computeDocumentSha256(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function absDaysDiff(isoA: string, isoB: string): number {
  const a = Date.parse(`${isoA}T00:00:00Z`);
  const b = Date.parse(`${isoB}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.POSITIVE_INFINITY;
  return Math.abs(Math.round((a - b) / 86400000));
}

export function detectDuplicateInvoices(params: {
  candidate: DuplicateCandidateInput;
  existingInvoices: Invoice[];
}): DuplicateMatch[] {
  const { candidate, existingInvoices } = params;
  const normCandidateNum = normalizeDuplicateText(candidate.invoiceNumber);
  const normCandidateVendor = normalizeDuplicateText(candidate.vendorName);
  const matches: DuplicateMatch[] = [];

  for (const inv of existingInvoices) {
    if (candidate.id && inv.id === candidate.id) continue;
    if (isConfirmedDuplicate(inv)) continue;

    const reasons: string[] = [];
    let bestType: DuplicateMatchReason | null = null;
    let confidence = 0;

    if (
      candidate.documentHash &&
      inv.document_hash &&
      candidate.documentHash === inv.document_hash
    ) {
      reasons.push("Identical uploaded document SHA-256 hash.");
      bestType = "exact_document_hash";
      confidence = 1.0;
    }

    const normExistingNum = normalizeDuplicateText(inv.invoice_number);
    const normExistingVendor = normalizeDuplicateText(inv.vendor?.name ?? "");
    const sameVendor =
      Boolean(candidate.vendorId && candidate.vendorId === inv.vendor_id) ||
      Boolean(
        normCandidateVendor &&
        normExistingVendor &&
        normCandidateVendor === normExistingVendor
      );

    if (sameVendor && normCandidateNum && normCandidateNum === normExistingNum) {
      reasons.push(
        `Same supplier and normalized invoice number (${inv.invoice_number}).`
      );
      if (confidence < 0.96) {
        bestType = "same_vendor_invoice_number";
        confidence = 0.96;
      }
    } else if (
      normCandidateNum &&
      normCandidateNum === normExistingNum &&
      Math.abs(Number(candidate.amount) - Number(inv.amount)) <= 1
    ) {
      reasons.push(
        `Matching normalized invoice # (${inv.invoice_number}) and identical amount (₹${Number(inv.amount).toLocaleString("en-IN")}).`
      );
      if (confidence < 0.85) {
        bestType = "similar_invoice_number_amount";
        confidence = 0.85;
      }
    } else if (
      sameVendor &&
      Math.abs(Number(candidate.amount) - Number(inv.amount)) <= 1 &&
      absDaysDiff(candidate.deliveryDate, inv.delivery_date) <= 3
    ) {
      reasons.push(
        `Same supplier, identical amount (₹${Number(inv.amount).toLocaleString("en-IN")}), and delivery date within 3 days of ${inv.delivery_date}.`
      );
      if (confidence < 0.78) {
        bestType = "same_vendor_amount_date";
        confidence = 0.78;
      }
    }

    if (bestType) {
      matches.push({
        existingInvoice: inv,
        matchType: bestType,
        confidence,
        reasons,
      });
    }
  }

  return matches.sort((a, b) => b.confidence - a.confidence);
}
