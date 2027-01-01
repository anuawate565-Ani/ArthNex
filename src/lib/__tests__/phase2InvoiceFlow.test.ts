import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInitialInvoiceFormState,
  mapExtractedInvoiceToFormState,
  validateInvoiceFormSubmission,
} from "../invoiceFormValidation.ts";
import {
  type InvoicePersistenceRepo,
  SaveInvoiceError,
  saveInvoiceWithCompensation,
} from "../invoicePersistence.ts";
import type { ExtractedInvoiceData, VerifiedInvoiceSubmission } from "../types.ts";

function makeExtracted(
  overrides: Partial<ExtractedInvoiceData> = {}
): ExtractedInvoiceData {
  return {
    vendor_name: "Apex Precision Tools",
    udyam_number: "UDYAM-MH-26-0048291",
    udyam_format_valid: true,
    udyam_registration_date: "2021-04-12",
    enterprise_tier: "Micro",
    activity_type: "Manufacturing",
    invoice_number: "APX-2027-0118",
    amount: 120000,
    delivery_date: "2027-02-10",
    has_written_agreement: true,
    agreed_credit_days: 45,
    detected_defect_dispute: false,
    defect_objection_date: null,
    defect_reason: null,
    ...overrides,
  };
}

function makeSubmission(
  overrides: Partial<VerifiedInvoiceSubmission> = {}
): VerifiedInvoiceSubmission {
  return {
    vendorName: "Apex Precision Tools",
    udyamNumber: "UDYAM-MH-26-0048291",
    udyamRegistrationDate: "2021-04-12",
    enterpriseTier: "Micro",
    activityType: "Manufacturing",
    udyamVerified: false,
    invoiceNumber: "APX-2027-0118",
    amount: 120000,
    deliveryDate: "2027-02-10",
    hasWrittenAgreement: true,
    agreedCreditDays: 45,
    hasDefectObjection: true,
    defectObjectionDate: "2027-02-18",
    defectReason: "Tolerance deviation",
    ...overrides,
  };
}

describe("Phase 2: Form state defaults, validation, and defect preservation", () => {
  it("initializes blank form with Unknown tier/activity, empty dates/days, unspecified agreement, and udyamVerified=false", () => {
    const init = createInitialInvoiceFormState();
    assert.equal(init.enterpriseTier, "Unknown");
    assert.equal(init.activityType, "Unknown");
    assert.equal(init.invoiceNumber, "");
    assert.equal(init.amount, "");
    assert.equal(init.deliveryDate, "");
    assert.equal(init.agreedCreditDays, "");
    assert.equal(init.writtenAgreementStatus, "unspecified");
    assert.equal(init.udyamVerified, false);
    assert.equal(init.hasDefectObjection, false);
  });

  it("maps extracted 0 amount as '0', preserves null fields as '', maps 3-state agreement, and preserves defect & Udyam date", () => {
    const mapped = mapExtractedInvoiceToFormState(
      makeExtracted({
        invoice_number: null,
        amount: 0,
        delivery_date: null,
        has_written_agreement: null,
        agreed_credit_days: null,
        udyam_registration_date: "2021-04-12",
        detected_defect_dispute: true,
        defect_objection_date: "2027-02-18",
        defect_reason: "Bore out of spec",
      })
    );

    assert.equal(mapped.invoiceNumber, "");
    assert.equal(mapped.amount, "0");
    assert.equal(mapped.deliveryDate, "");
    assert.equal(mapped.agreedCreditDays, "");
    assert.equal(mapped.writtenAgreementStatus, "unspecified");
    assert.equal(mapped.udyamRegistrationDate, "2021-04-12");
    assert.equal(mapped.udyamVerified, false);
    assert.equal(mapped.hasDefectObjection, true);
    assert.equal(mapped.defectObjectionDate, "2027-02-18");
    assert.equal(mapped.defectReason, "Bore out of spec");
  });

  it("requires explicit invoice#, deliveryDate, >0 amount, Yes/No agreement, explicit creditDays, and valid 15d defect window", () => {
    const base = {
      vendorName: "Apex Precision Tools",
      udyamNumber: null,
      udyamRegistrationDate: null,
      enterpriseTier: "Unknown" as const,
      activityType: "Unknown" as const,
      udyamVerified: false,
      invoiceNumber: "APX-01",
      amount: "50000",
      deliveryDate: "2027-02-10",
      agreedCreditDays: "0",
      writtenAgreementStatus: "yes" as const,
      hasDefectObjection: false,
      defectObjectionDate: "",
      defectReason: "",
    };

    // Written agreement = yes + explicit 0 credit days is valid
    const zeroWithWritten = validateInvoiceFormSubmission(base);
    assert.equal(zeroWithWritten.ok, true);
    if (zeroWithWritten.ok) {
      assert.equal(zeroWithWritten.payload.hasWrittenAgreement, true);
      assert.equal(zeroWithWritten.payload.agreedCreditDays, 0);
    }

    // Written agreement = no + explicit 0 credit days is valid
    const zeroWithNoWritten = validateInvoiceFormSubmission({
      ...base,
      writtenAgreementStatus: "no",
      agreedCreditDays: "0",
    });
    assert.equal(zeroWithNoWritten.ok, true);
    if (zeroWithNoWritten.ok) {
      assert.equal(zeroWithNoWritten.payload.hasWrittenAgreement, false);
      assert.equal(zeroWithNoWritten.payload.agreedCreditDays, 0);
    }

    // Defect objection Day 0 (inclusive) and Day 15 (inclusive) pass; Day 16 fails
    assert.equal(
      validateInvoiceFormSubmission({
        ...base,
        hasDefectObjection: true,
        defectObjectionDate: "2027-02-10",
        defectReason: "Damaged on arrival",
      }).ok,
      true
    );
    assert.equal(
      validateInvoiceFormSubmission({
        ...base,
        hasDefectObjection: true,
        defectObjectionDate: "2027-02-25",
        defectReason: "Tolerance failure on Day 15",
      }).ok,
      true
    );

    assert.equal(
      validateInvoiceFormSubmission({ ...base, invoiceNumber: "   " }).ok,
      false
    );
    assert.equal(validateInvoiceFormSubmission({ ...base, amount: "0" }).ok, false);
    assert.equal(validateInvoiceFormSubmission({ ...base, deliveryDate: "" }).ok, false);
    assert.equal(
      validateInvoiceFormSubmission({ ...base, writtenAgreementStatus: "unspecified" })
        .ok,
      false
    );
    assert.equal(
      validateInvoiceFormSubmission({ ...base, agreedCreditDays: "" }).ok,
      false
    );
    assert.equal(
      validateInvoiceFormSubmission({
        ...base,
        hasDefectObjection: true,
        defectObjectionDate: "2027-02-26", // Day 16 -> outside 15d window
        defectReason: "Late objection",
      }).ok,
      false
    );
  });
});

describe("Phase 2: Defect-objection compensating rollback", () => {
  it("persists vendor -> invoice -> defect_objection on valid submission", async () => {
    const calls: string[] = [];
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        calls.push("insertVendor");
        return { id: "v-1" };
      },
      async insertInvoice() {
        calls.push("insertInvoice");
        return { id: "i-1" };
      },
      async insertDefectObjection() {
        calls.push("insertDefectObjection");
        return { id: "d-1" };
      },
      async deleteInvoice() {
        calls.push("deleteInvoice");
        return { deletedIds: [] };
      },
      async deleteVendor() {
        calls.push("deleteVendor");
        return { deletedIds: [] };
      },
    };

    const res = await saveInvoiceWithCompensation(repo, makeSubmission(), () => {});
    assert.deepEqual(res, {
      vendorId: "v-1",
      invoiceId: "i-1",
      defectObjectionId: "d-1",
    });
    assert.deepEqual(calls, ["insertVendor", "insertInvoice", "insertDefectObjection"]);
  });

  it("rolls back invoice and vendor (verifying deleted IDs) when defect_objection insert fails", async () => {
    const calls: string[] = [];
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        calls.push("insertVendor");
        return { id: "v-1" };
      },
      async insertInvoice() {
        calls.push("insertInvoice");
        return { id: "i-1" };
      },
      async insertDefectObjection() {
        calls.push("insertDefectObjection");
        return { id: null, errorCode: "P0001" };
      },
      async deleteInvoice(id) {
        calls.push(`deleteInvoice:${id}`);
        return { deletedIds: [id] };
      },
      async deleteVendor(id) {
        calls.push(`deleteVendor:${id}`);
        return { deletedIds: [id] };
      },
    };

    await assert.rejects(
      () => saveInvoiceWithCompensation(repo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.phase, "defect_objection_insert");
        assert.equal(err.rollbackStatus, "rolled_back");
        assert.equal(err.originalErrorCode, "P0001");
        assert.equal(err.rollbackErrorCode, undefined);
        return true;
      }
    );
    assert.deepEqual(calls, [
      "insertVendor",
      "insertInvoice",
      "insertDefectObjection",
      "deleteInvoice:i-1",
      "deleteVendor:v-1",
    ]);
  });

  it("treats 0-row invoice DELETE as failure and NEVER deletes vendor when invoice deletion fails", async () => {
    const calls: string[] = [];
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        return { id: "v-1" };
      },
      async insertInvoice() {
        return { id: "i-1" };
      },
      async insertDefectObjection() {
        return { id: null, errorCode: "P0001" };
      },
      async deleteInvoice() {
        calls.push("deleteInvoice");
        // Error-free DELETE returning 0 rows!
        return { deletedIds: [] };
      },
      async deleteVendor() {
        calls.push("deleteVendor");
        return { deletedIds: ["v-1"] };
      },
    };

    await assert.rejects(
      () => saveInvoiceWithCompensation(repo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.rollbackStatus, "partial_invoice_saved");
        assert.equal(err.originalErrorCode, "P0001");
        assert.equal(err.rollbackErrorCode, "ZERO_ROWS_AFFECTED");
        return true;
      }
    );
    // Vendor delete must NOT have been called!
    assert.deepEqual(calls, ["deleteInvoice"]);
  });

  it("reports invoice_deleted_vendor_retained when invoice delete succeeds but vendor delete fails", async () => {
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        return { id: "v-1" };
      },
      async insertInvoice() {
        return { id: "i-1" };
      },
      async insertDefectObjection() {
        return { id: null, errorCode: "P0001" };
      },
      async deleteInvoice(id) {
        return { deletedIds: [id] };
      },
      async deleteVendor() {
        return { deletedIds: [], errorCode: "42501" };
      },
    };

    await assert.rejects(
      () => saveInvoiceWithCompensation(repo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.rollbackStatus, "invoice_deleted_vendor_retained");
        assert.equal(err.originalErrorCode, "P0001");
        assert.equal(err.rollbackErrorCode, "42501");
        return true;
      }
    );
  });

  it("skips defect_objections insert when hasDefectObjection is false", async () => {
    const calls: string[] = [];
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        calls.push("insertVendor");
        return { id: "v-1" };
      },
      async insertInvoice() {
        calls.push("insertInvoice");
        return { id: "i-1" };
      },
      async insertDefectObjection() {
        calls.push("insertDefectObjection");
        return { id: "d-1" };
      },
      async deleteInvoice() {
        return { deletedIds: [] };
      },
      async deleteVendor() {
        return { deletedIds: [] };
      },
    };

    const res = await saveInvoiceWithCompensation(
      repo,
      makeSubmission({
        hasDefectObjection: false,
        defectObjectionDate: null,
        defectReason: null,
      }),
      () => {}
    );
    assert.deepEqual(res, { vendorId: "v-1", invoiceId: "i-1", defectObjectionId: null });
    assert.deepEqual(calls, ["insertVendor", "insertInvoice"]);
  });

  it("cleans up vendor on insertInvoice failure and surfaces vendor_cleanup_failed when delete fails", async () => {
    const calls: string[] = [];
    const cleanRepo: InvoicePersistenceRepo = {
      async insertVendor() {
        calls.push("insertVendor");
        return { id: "v-1" };
      },
      async insertInvoice() {
        calls.push("insertInvoice");
        return { id: null, errorCode: "23505" };
      },
      async insertDefectObjection() {
        return { id: null };
      },
      async deleteInvoice() {
        calls.push("deleteInvoice");
        return { deletedIds: [] };
      },
      async deleteVendor(id) {
        calls.push(`deleteVendor:${id}`);
        return { deletedIds: [id] };
      },
    };

    await assert.rejects(
      () => saveInvoiceWithCompensation(cleanRepo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.phase, "invoice_insert");
        assert.equal(err.rollbackStatus, "rolled_back");
        assert.equal(err.originalErrorCode, "23505");
        return true;
      }
    );
    assert.deepEqual(calls, ["insertVendor", "insertInvoice", "deleteVendor:v-1"]);

    const failCleanupRepo: InvoicePersistenceRepo = {
      ...cleanRepo,
      async deleteVendor() {
        return { deletedIds: [], errorCode: "42501" };
      },
    };
    await assert.rejects(
      () => saveInvoiceWithCompensation(failCleanupRepo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.phase, "invoice_insert");
        assert.equal(err.rollbackStatus, "vendor_cleanup_failed");
        assert.equal(err.originalErrorCode, "23505");
        assert.equal(err.rollbackErrorCode, "42501");
        return true;
      }
    );
  });

  it("never deletes a reused existing vendor during compensating rollback", async () => {
    const calls: string[] = [];
    const repo: InvoicePersistenceRepo = {
      async insertVendor() {
        calls.push("reuseVendor");
        return { id: "v-existing", reusedExisting: true };
      },
      async insertInvoice() {
        calls.push("insertInvoice");
        return { id: "i-new" };
      },
      async insertDefectObjection() {
        calls.push("insertDefectObjection");
        return { id: null, errorCode: "P0001" };
      },
      async deleteInvoice(id) {
        calls.push(`deleteInvoice:${id}`);
        return { deletedIds: [id] };
      },
      async deleteVendor(id) {
        calls.push(`deleteVendor:${id}`);
        return { deletedIds: [id] };
      },
    };

    await assert.rejects(
      () => saveInvoiceWithCompensation(repo, makeSubmission(), () => {}),
      (err: unknown) => {
        assert.ok(err instanceof SaveInvoiceError);
        assert.equal(err.rollbackStatus, "rolled_back");
        return true;
      }
    );
    assert.deepEqual(calls, [
      "reuseVendor",
      "insertInvoice",
      "insertDefectObjection",
      "deleteInvoice:i-new",
    ]);
  });
});
