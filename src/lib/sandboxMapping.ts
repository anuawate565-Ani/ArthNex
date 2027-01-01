import type {
  Invoice,
  InvoiceDiscrepancy,
  InvoicePayment,
  Vendor,
  VerifiedInvoiceSubmission,
} from "./types.ts";

/**
 * Resolves a payment ID cleanly after a demo-to-sandbox transition.
 * Never returns the stale demo UUID when operating on a cloned sandbox company.
 */
export function resolveClonedPaymentId(params: {
  origInvoice: Pick<Invoice, "id" | "company_id" | "payments">;
  origPaymentId: string;
  targetCompanyId: string;
  targetInvoiceId: string;
  targetPayments: InvoicePayment[];
}): string | null {
  const { origInvoice, origPaymentId, targetCompanyId, targetPayments } = params;
  if (targetCompanyId === origInvoice.company_id) {
    return targetPayments.some((p) => p.id === origPaymentId) || !targetPayments.length
      ? origPaymentId
      : null;
  }

  const origPayments = origInvoice.payments ?? [];
  const orig = origPayments.find((p) => p.id === origPaymentId);
  if (!orig) return null;

  if (orig.reference_number) {
    const byRef = targetPayments.filter(
      (p) =>
        p.reference_number === orig.reference_number &&
        p.payment_date === orig.payment_date &&
        Math.abs(Number(p.amount) - Number(orig.amount)) <= 0.01
    );
    if (byRef.length === 1) return byRef[0].id;
  }

  const sortPayments = (arr: InvoicePayment[]) =>
    [...arr].sort((a, b) =>
      a.payment_date !== b.payment_date
        ? a.payment_date.localeCompare(b.payment_date)
        : a.id.localeCompare(b.id)
    );

  const sortedOrig = sortPayments(origPayments);
  const origIdx = sortedOrig.findIndex((p) => p.id === origPaymentId);
  const sortedTarget = sortPayments(targetPayments);

  const exactAttrMatches = sortedTarget.filter(
    (p) =>
      p.payment_date === orig.payment_date &&
      Math.abs(Number(p.amount) - Number(orig.amount)) <= 0.01 &&
      p.payment_mode === orig.payment_mode &&
      p.status === orig.status
  );
  if (exactAttrMatches.length === 1) return exactAttrMatches[0].id;

  const byPos = origIdx >= 0 ? sortedTarget[origIdx] : undefined;
  if (
    byPos &&
    byPos.payment_date === orig.payment_date &&
    Math.abs(Number(byPos.amount) - Number(orig.amount)) <= 0.01
  ) {
    return byPos.id;
  }

  return null;
}

/**
 * Resolves a discrepancy ID cleanly after a demo-to-sandbox transition.
 * Never returns the stale demo UUID when operating on a cloned sandbox company.
 */
export function resolveClonedDiscrepancyId(params: {
  origInvoice: Pick<Invoice, "id" | "company_id" | "discrepancies">;
  origDiscrepancyId: string;
  targetCompanyId: string;
  targetDiscrepancies: InvoiceDiscrepancy[];
}): string | null {
  const { origInvoice, origDiscrepancyId, targetCompanyId, targetDiscrepancies } = params;
  if (targetCompanyId === origInvoice.company_id) {
    return targetDiscrepancies.some((d) => d.id === origDiscrepancyId) ||
      !targetDiscrepancies.length
      ? origDiscrepancyId
      : null;
  }

  const origList = origInvoice.discrepancies ?? [];
  const orig = origList.find((d) => d.id === origDiscrepancyId);
  if (!orig) return null;

  const matches = targetDiscrepancies.filter(
    (d) =>
      d.category === orig.category &&
      d.severity === orig.severity &&
      d.title === orig.title &&
      (d.expected_value ?? null) === (orig.expected_value ?? null) &&
      (d.actual_value ?? null) === (orig.actual_value ?? null)
  );
  if (matches.length === 1) return matches[0].id;

  const sortDisc = (arr: InvoiceDiscrepancy[]) =>
    [...arr].sort((a, b) => a.id.localeCompare(b.id));
  const origIdx = sortDisc(origList).findIndex((d) => d.id === origDiscrepancyId);
  const byPos = origIdx >= 0 ? sortDisc(targetDiscrepancies)[origIdx] : undefined;
  if (byPos && byPos.category === orig.category && byPos.title === orig.title) {
    return byPos.id;
  }

  return null;
}

/**
 * Verifies a Supabase mutation actually updated/deleted at least the expected row.
 * Prevents silent zero-row post-clone false-success updates.
 */
export function assertMutationAffectedRow(params: {
  error: { message?: string } | null;
  rows: Array<{ id?: unknown }> | null;
  actionLabel: string;
}): string {
  if (params.error) {
    throw new Error(params.error.message ?? `${params.actionLabel} failed.`);
  }
  if (!Array.isArray(params.rows) || params.rows.length !== 1 || !params.rows[0]?.id) {
    throw new Error(
      `${params.actionLabel} did not match an editable sandbox record (0 rows updated).`
    );
  }
  return String(params.rows[0].id);
}

/**
 * Computes deterministic vendor eligibility status for newly submitted invoice intake
 * matching Postgres `sync_vendor_eligibility()` rules cleanly so pre-save discrepancy
 * checks (F-10) never run against a missing `vendor` object.
 */
export function buildVendorContextForIntake(params: {
  companyId: string;
  vendorId: string;
  payload: VerifiedInvoiceSubmission;
  existingVendor?: Vendor | null;
}): Vendor {
  if (params.existingVendor) {
    return params.existingVendor;
  }
  const { payload } = params;
  const tier = payload.enterpriseTier;
  const act = payload.activityType;
  const udyamValid = Boolean(
    payload.udyamNumber &&
    /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/i.test(payload.udyamNumber.trim())
  );

  let status: Vendor["supplier_eligibility_status"] = "Pending_Verification";
  let is43bhEligible = false;

  if (tier === "Medium" || tier === "Unregistered" || act === "Trader") {
    status = "Not_Eligible";
    is43bhEligible = false;
  } else if (
    udyamValid &&
    payload.udyamVerified &&
    (tier === "Micro" || tier === "Small") &&
    (act === "Manufacturing" || act === "Service")
  ) {
    status = "Eligible";
    is43bhEligible = true;
  }

  return {
    id: params.vendorId || "pending-vendor",
    company_id: params.companyId,
    name: payload.vendorName,
    udyam_number: payload.udyamNumber,
    udyam_format_valid: udyamValid,
    udyam_registration_date: payload.udyamRegistrationDate,
    gstin: payload.vendorGstin ?? null,
    enterprise_tier: tier,
    activity_type: act,
    supplier_eligibility_status: status,
    eligibility_reason: null,
    eligibility_source: payload.udyamVerified
      ? "User Confirmed Udyam Portal Check"
      : null,
    eligibility_verified_at: payload.udyamVerified ? new Date().toISOString() : null,
    is_43bh_eligible: is43bhEligible,
    created_at: new Date().toISOString(),
  };
}
