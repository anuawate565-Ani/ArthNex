import { addDaysIso } from "./arbitrage.ts";
import { parseDateStructured } from "./dateParser.ts";
import type {
  ActivityType,
  EnterpriseTier,
  ExtractedInvoiceData,
  VerifiedInvoiceSubmission,
} from "./types.ts";

export type WrittenAgreementStatus = "yes" | "no" | "unspecified";

export const MAX_NUMERIC_14_2 = 999999999999.99;
export const MAX_NUMERIC_10_2 = 99999999.99;

function hasAtMostTwoDecimals(raw: string): boolean {
  const m = raw.trim().match(/^[+-]?\d+(?:\.(\d+))?$/);
  if (!m) return false;
  return !m[1] || m[1].length <= 2;
}

export function validateOptionalDecimalField(
  raw: string | null | undefined,
  label: string,
  options: { allowNegative: boolean; maxAbs: number }
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: true, value: null };
  if (!hasAtMostTwoDecimals(trimmed)) {
    return {
      ok: false,
      error: `${label} must be a valid decimal number with at most 2 decimal places.`,
    };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    return { ok: false, error: `${label} must be a finite number.` };
  }
  if (!options.allowNegative && n < 0) {
    return { ok: false, error: `${label} cannot be negative.` };
  }
  if (Math.abs(n) > options.maxAbs) {
    return {
      ok: false,
      error: `${label} exceeds the supported database limit (${options.maxAbs.toLocaleString("en-IN")}).`,
    };
  }
  return { ok: true, value: n };
}

export interface InvoiceFormStateValues {
  vendorName: string;
  enterpriseTier: EnterpriseTier;
  activityType: ActivityType;
  invoiceNumber: string;
  amount: string;
  cgstAmount?: string;
  sgstAmount?: string;
  igstAmount?: string;
  otherCharges?: string;
  roundOff?: string;
  deliveryDate: string;
  agreedCreditDays: string;
  creditDaysSource: "default" | "extracted" | "user_entered";
  writtenAgreementStatus: WrittenAgreementStatus;
  udyamNumber: string;
  udyamRegistrationDate: string | null;
  udyamVerified: boolean;
  hasDefectObjection: boolean;
  defectObjectionDate: string;
  defectReason: string;
}

export function createInitialInvoiceFormState(): InvoiceFormStateValues {
  return {
    vendorName: "",
    enterpriseTier: "Unknown",
    activityType: "Unknown",
    invoiceNumber: "",
    amount: "",
    cgstAmount: "",
    sgstAmount: "",
    igstAmount: "",
    otherCharges: "",
    roundOff: "",
    deliveryDate: "",
    agreedCreditDays: "",
    creditDaysSource: "default",
    writtenAgreementStatus: "unspecified",
    udyamNumber: "",
    udyamRegistrationDate: null,
    udyamVerified: false,
    hasDefectObjection: false,
    defectObjectionDate: "",
    defectReason: "",
  };
}

/**
 * Maps extracted invoice data into UI form state without fabricating defaults
 * for missing values. Preserves explicit 0 amount as "0", preserves 3-state
 * written agreement status, and preserves Udyam registration date, GST
 * components, & defect data.
 */
export function mapExtractedInvoiceToFormState(
  d: ExtractedInvoiceData
): InvoiceFormStateValues {
  const writtenAgreementStatus: WrittenAgreementStatus =
    d.has_written_agreement === true
      ? "yes"
      : d.has_written_agreement === false
        ? "no"
        : "unspecified";

  const optStr = (v: number | null | undefined) =>
    v !== null && v !== undefined && Number.isFinite(v) ? String(v) : "";

  return {
    vendorName: d.vendor_name ?? "",
    enterpriseTier: d.enterprise_tier,
    activityType: d.activity_type,
    invoiceNumber: d.invoice_number ?? "",
    amount: d.amount !== null ? String(d.amount) : "",
    cgstAmount: optStr(d.cgst_amount),
    sgstAmount: optStr(d.sgst_amount),
    igstAmount: optStr(d.igst_amount),
    otherCharges: optStr(d.other_charges),
    roundOff: optStr(d.round_off),
    deliveryDate: d.delivery_date ?? "",
    agreedCreditDays: d.agreed_credit_days !== null ? String(d.agreed_credit_days) : "",
    creditDaysSource: d.agreed_credit_days !== null ? "extracted" : "user_entered",
    writtenAgreementStatus,
    udyamNumber: d.udyam_number ?? "",
    udyamRegistrationDate: d.udyam_registration_date ?? null,
    udyamVerified: false,
    hasDefectObjection: d.detected_defect_dispute,
    defectObjectionDate: d.defect_objection_date ?? "",
    defectReason: d.defect_reason ?? "",
  };
}

export type FormValidationResult =
  { ok: true; payload: VerifiedInvoiceSubmission } | { ok: false; error: string };

export function validateInvoiceFormSubmission(params: {
  vendorName: string;
  udyamNumber: string | null;
  udyamRegistrationDate: string | null;
  enterpriseTier: EnterpriseTier;
  activityType: ActivityType;
  udyamVerified: boolean;
  invoiceNumber: string;
  amount: string;
  cgstAmount?: string;
  sgstAmount?: string;
  igstAmount?: string;
  otherCharges?: string;
  roundOff?: string;
  deliveryDate: string;
  agreedCreditDays: string;
  writtenAgreementStatus: WrittenAgreementStatus;
  hasDefectObjection: boolean;
  defectObjectionDate: string;
  defectReason: string;
}): FormValidationResult {
  const vendorName = params.vendorName.trim();
  const invoiceNumber = params.invoiceNumber.trim();
  const trimmedAmount = params.amount.trim();
  const numAmount = trimmedAmount === "" ? NaN : Number(trimmedAmount);

  if (!vendorName) {
    return { ok: false, error: "Vendor Name is required." };
  }
  if (!invoiceNumber) {
    return {
      ok: false,
      error: "Invoice # is required and cannot be auto-generated.",
    };
  }
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    return {
      ok: false,
      error: "Invoice Amount must be a strictly positive number (> 0).",
    };
  }
  if (!hasAtMostTwoDecimals(trimmedAmount) || numAmount > MAX_NUMERIC_14_2) {
    return {
      ok: false,
      error: `Invoice Amount must have at most 2 decimal places and not exceed ${MAX_NUMERIC_14_2.toLocaleString("en-IN")}.`,
    };
  }

  const cgstCheck = validateOptionalDecimalField(params.cgstAmount, "CGST", {
    allowNegative: false,
    maxAbs: MAX_NUMERIC_14_2,
  });
  if (!cgstCheck.ok) return cgstCheck;
  const sgstCheck = validateOptionalDecimalField(params.sgstAmount, "SGST", {
    allowNegative: false,
    maxAbs: MAX_NUMERIC_14_2,
  });
  if (!sgstCheck.ok) return sgstCheck;
  const igstCheck = validateOptionalDecimalField(params.igstAmount, "IGST", {
    allowNegative: false,
    maxAbs: MAX_NUMERIC_14_2,
  });
  if (!igstCheck.ok) return igstCheck;
  const otherCheck = validateOptionalDecimalField(params.otherCharges, "Other Charges", {
    allowNegative: false,
    maxAbs: MAX_NUMERIC_14_2,
  });
  if (!otherCheck.ok) return otherCheck;
  const roundOffCheck = validateOptionalDecimalField(params.roundOff, "Round-Off", {
    allowNegative: true,
    maxAbs: MAX_NUMERIC_10_2,
  });
  if (!roundOffCheck.ok) return roundOffCheck;

  const deliveryCheck = parseDateStructured(params.deliveryDate);
  if (deliveryCheck.status !== "ok") {
    return {
      ok: false,
      error: "Please enter a valid Delivery Date (YYYY-MM-DD).",
    };
  }

  if (params.writtenAgreementStatus === "unspecified") {
    return {
      ok: false,
      error:
        "Please explicitly confirm whether a Written Agreement / PO exists (Yes or No).",
    };
  }

  const trimmedCreditDays = params.agreedCreditDays.trim();
  const parsedDays = trimmedCreditDays === "" ? NaN : Number(trimmedCreditDays);
  if (!Number.isInteger(parsedDays) || parsedDays < 0 || parsedDays > 365) {
    return {
      ok: false,
      error:
        "Written Credit Days must be entered explicitly (0–365). Unknown credit terms cannot be saved without a database schema update.",
    };
  }

  let defectObjectionDate: string | null = null;
  let defectReason: string | null = null;

  if (params.hasDefectObjection) {
    const objDateCheck = parseDateStructured(params.defectObjectionDate);
    if (objDateCheck.status !== "ok") {
      return {
        ok: false,
        error: "Please enter a valid Defect Objection Date (YYYY-MM-DD).",
      };
    }
    const maxWindowDate = addDaysIso(deliveryCheck.value, 15);
    if (objDateCheck.value < deliveryCheck.value || objDateCheck.value > maxWindowDate) {
      return {
        ok: false,
        error: `Sec. 2(b) Violation: Defect objection date must be within 15 days of delivery (${deliveryCheck.value} to ${maxWindowDate}).`,
      };
    }
    const trimmedReason = params.defectReason.trim();
    if (!trimmedReason) {
      return {
        ok: false,
        error: "Please provide a Defect Objection Reason or clear the dispute toggle.",
      };
    }
    defectObjectionDate = objDateCheck.value;
    defectReason = trimmedReason;
  }

  return {
    ok: true,
    payload: {
      vendorName,
      udyamNumber: params.udyamNumber,
      udyamRegistrationDate: params.udyamRegistrationDate,
      enterpriseTier: params.enterpriseTier,
      activityType: params.activityType,
      udyamVerified: params.udyamVerified,
      invoiceNumber,
      amount: numAmount,
      ...(cgstCheck.value !== null ? { cgstAmount: cgstCheck.value } : {}),
      ...(sgstCheck.value !== null ? { sgstAmount: sgstCheck.value } : {}),
      ...(igstCheck.value !== null ? { igstAmount: igstCheck.value } : {}),
      ...(otherCheck.value !== null ? { otherCharges: otherCheck.value } : {}),
      ...(roundOffCheck.value !== null ? { roundOff: roundOffCheck.value } : {}),
      deliveryDate: deliveryCheck.value,
      hasWrittenAgreement: params.writtenAgreementStatus === "yes",
      agreedCreditDays: parsedDays,
      hasDefectObjection: params.hasDefectObjection,
      defectObjectionDate,
      defectReason,
    },
  };
}
