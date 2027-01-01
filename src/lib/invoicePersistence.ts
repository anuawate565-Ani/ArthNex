import type { VerifiedInvoiceSubmission } from "./types.ts";

export type SavePhase = "vendor_insert" | "invoice_insert" | "defect_objection_insert";

export type RollbackStatus =
  | "not_needed"
  | "rolled_back"
  | "vendor_cleanup_failed"
  | "invoice_deleted_vendor_retained"
  | "partial_invoice_saved";

export class SaveInvoiceError extends Error {
  readonly phase: SavePhase;
  readonly rollbackStatus: RollbackStatus;
  readonly originalErrorCode?: string;
  readonly rollbackErrorCode?: string;

  constructor(params: {
    message: string;
    phase: SavePhase;
    rollbackStatus: RollbackStatus;
    originalErrorCode?: string;
    rollbackErrorCode?: string;
  }) {
    super(params.message);
    this.name = "SaveInvoiceError";
    this.phase = params.phase;
    this.rollbackStatus = params.rollbackStatus;
    this.originalErrorCode = params.originalErrorCode;
    this.rollbackErrorCode = params.rollbackErrorCode;
  }
}

export interface InsertResult {
  id: string | null;
  errorCode?: string;
  reusedExisting?: boolean;
}

export interface DeleteResult {
  deletedIds: string[];
  errorCode?: string;
}

export interface InvoicePersistenceRepo {
  insertVendor(payload: VerifiedInvoiceSubmission): Promise<InsertResult>;
  insertInvoice(
    vendorId: string,
    payload: VerifiedInvoiceSubmission
  ): Promise<InsertResult>;
  insertDefectObjection(
    invoiceId: string,
    objectionDate: string,
    reason: string
  ): Promise<InsertResult>;
  // Must return deleted row IDs; 0 rows affected is treated as failed cleanup.
  deleteInvoice(invoiceId: string): Promise<DeleteResult>;
  deleteVendor(vendorId: string): Promise<DeleteResult>;
}

/**
 * Best-effort 3-step persistence with compensating rollback.
 * Does NOT guarantee ACID atomicity across separate Supabase PostgREST calls.
 * - Never deletes the vendor if invoice deletion fails.
 * - Verifies compensating deletes via returned row IDs (0 rows = failure).
 */
export async function saveInvoiceWithCompensation(
  repo: InvoicePersistenceRepo,
  payload: VerifiedInvoiceSubmission,
  logDiagnostic: (fields: Record<string, unknown>) => void = (fields) =>
    console.error(JSON.stringify({ level: "error", ...fields }))
): Promise<{ vendorId: string; invoiceId: string; defectObjectionId: string | null }> {
  const vendorRes = await repo.insertVendor(payload);
  if (vendorRes.errorCode || !vendorRes.id) {
    throw new SaveInvoiceError({
      message: "Failed to save supplier record. Please try again.",
      phase: "vendor_insert",
      rollbackStatus: "not_needed",
      originalErrorCode: vendorRes.errorCode ?? "VENDOR_INSERT_FAILED",
    });
  }

  const vendorId = vendorRes.id;
  const vendorIsOwnedNew = !vendorRes.reusedExisting;
  const invRes = await repo.insertInvoice(vendorId, payload);
  if (invRes.errorCode || !invRes.id) {
    const origCode = invRes.errorCode ?? "INVOICE_INSERT_FAILED";
    if (!vendorIsOwnedNew) {
      logDiagnostic({
        event: "invoice.save_rollback",
        phase: "invoice_insert",
        rollbackStatus: "rolled_back",
        originalErrorCode: origCode,
      });
      throw new SaveInvoiceError({
        message: "Failed to save invoice record. Existing supplier record preserved.",
        phase: "invoice_insert",
        rollbackStatus: "rolled_back",
        originalErrorCode: origCode,
      });
    }
    const vendDel = await repo.deleteVendor(vendorId);
    const vendDeleted = !vendDel.errorCode && vendDel.deletedIds.includes(vendorId);

    const rollbackStatus: RollbackStatus = vendDeleted
      ? "rolled_back"
      : "vendor_cleanup_failed";
    const rollbackErrorCode = vendDeleted
      ? undefined
      : (vendDel.errorCode ?? "ZERO_ROWS_AFFECTED");

    logDiagnostic({
      event: "invoice.save_rollback",
      phase: "invoice_insert",
      rollbackStatus,
      originalErrorCode: origCode,
      rollbackErrorCode,
    });

    throw new SaveInvoiceError({
      message: vendDeleted
        ? "Failed to save invoice record. Temporary supplier record was rolled back."
        : "Failed to save invoice record and temporary supplier cleanup did not complete.",
      phase: "invoice_insert",
      rollbackStatus,
      originalErrorCode: origCode,
      rollbackErrorCode,
    });
  }

  const invoiceId = invRes.id;

  if (
    !payload.hasDefectObjection ||
    !payload.defectObjectionDate ||
    !payload.defectReason
  ) {
    return { vendorId, invoiceId, defectObjectionId: null };
  }

  const objRes = await repo.insertDefectObjection(
    invoiceId,
    payload.defectObjectionDate,
    payload.defectReason
  );

  if (!objRes.errorCode && objRes.id) {
    return { vendorId, invoiceId, defectObjectionId: objRes.id };
  }

  const origCode = objRes.errorCode ?? "DEFECT_OBJECTION_INSERT_FAILED";

  // Step 3a: Delete invoice FIRST and verify affected row ID
  const invDel = await repo.deleteInvoice(invoiceId);
  const invDeleted = !invDel.errorCode && invDel.deletedIds.includes(invoiceId);

  if (!invDeleted) {
    // MANDATORY SAFEGUARD: Never delete the vendor if invoice deletion fails!
    const rollbackErrorCode = invDel.errorCode ?? "ZERO_ROWS_AFFECTED";
    logDiagnostic({
      event: "invoice.save_rollback",
      phase: "defect_objection_insert",
      rollbackStatus: "partial_invoice_saved",
      originalErrorCode: origCode,
      rollbackErrorCode,
    });
    throw new SaveInvoiceError({
      message: `Invoice ${payload.invoiceNumber} was saved, but logging its defect objection failed and automatic rollback could not complete. Open the invoice in the ledger to log the defect objection manually.`,
      phase: "defect_objection_insert",
      rollbackStatus: "partial_invoice_saved",
      originalErrorCode: origCode,
      rollbackErrorCode,
    });
  }

  // Step 3b: Invoice deletion verified; delete vendor ONLY if created by this save operation
  if (!vendorIsOwnedNew) {
    logDiagnostic({
      event: "invoice.save_rollback",
      phase: "defect_objection_insert",
      rollbackStatus: "rolled_back",
      originalErrorCode: origCode,
    });
    throw new SaveInvoiceError({
      message:
        "Could not log the defect objection; the new invoice record was rolled back while preserving your existing supplier record.",
      phase: "defect_objection_insert",
      rollbackStatus: "rolled_back",
      originalErrorCode: origCode,
    });
  }

  const vendDel = await repo.deleteVendor(vendorId);
  const vendDeleted = !vendDel.errorCode && vendDel.deletedIds.includes(vendorId);

  if (vendDeleted) {
    logDiagnostic({
      event: "invoice.save_rollback",
      phase: "defect_objection_insert",
      rollbackStatus: "rolled_back",
      originalErrorCode: origCode,
    });
    throw new SaveInvoiceError({
      message:
        "Could not log the defect objection; the new invoice and supplier records were rolled back. Please review the objection details and retry.",
      phase: "defect_objection_insert",
      rollbackStatus: "rolled_back",
      originalErrorCode: origCode,
    });
  }

  const rollbackErrorCode = vendDel.errorCode ?? "ZERO_ROWS_AFFECTED";
  logDiagnostic({
    event: "invoice.save_rollback",
    phase: "defect_objection_insert",
    rollbackStatus: "invoice_deleted_vendor_retained",
    originalErrorCode: origCode,
    rollbackErrorCode,
  });
  throw new SaveInvoiceError({
    message:
      "Could not log the defect objection; the new invoice was rolled back, though cleanup of the temporary supplier record did not complete.",
    phase: "defect_objection_insert",
    rollbackStatus: "invoice_deleted_vendor_retained",
    originalErrorCode: origCode,
    rollbackErrorCode,
  });
}
