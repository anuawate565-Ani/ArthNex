import { minorUnitsToRupees, parseAmountStructured } from "./amountParser.ts";
import { MAX_CREDIT_TERM_DAYS, parseCreditTermStructured } from "./creditTermParser.ts";
import {
  isValidUdyamFormat,
  normalizeDateToIso,
  parseInvoiceStructured,
} from "./ruleParser.ts";
import type {
  ActivityType,
  EnterpriseTier,
  ExtractedInvoiceData,
  ExtractedLineItemInput,
  ExtractInvoiceResponse,
} from "./types.ts";

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

/**
 * Strict boolean normalization (BUG-12).
 * Prevents JavaScript truthy coercion bugs like `Boolean("no") === true`
 * or `Boolean("false") === true`.
 */
export function parseStrictBoolean(rawValue: unknown): boolean | null {
  if (typeof rawValue === "boolean") return rawValue;
  if (typeof rawValue === "number") {
    if (rawValue === 1) return true;
    if (rawValue === 0) return false;
    return null;
  }
  if (typeof rawValue === "string") {
    const norm = rawValue
      .trim()
      .toLowerCase()
      .replace(/[.!]+$/g, "");
    if (["true", "yes", "y", "1", "raised", "submitted"].includes(norm)) return true;
    if (
      [
        "false",
        "no",
        "n",
        "0",
        "none",
        "nil",
        "n/a",
        "not submitted",
        "not raised",
        "no objection",
      ].includes(norm)
    ) {
      return false;
    }
  }
  return null;
}

function parseStrictNumber(rawValue: unknown): number | null {
  if (typeof rawValue === "number") {
    return Number.isFinite(rawValue) ? rawValue : null;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function sanitizeLineItems(rawItems: unknown): ExtractedLineItemInput[] {
  if (!Array.isArray(rawItems)) return [];
  const clean: ExtractedLineItemInput[] = [];
  rawItems.forEach((entry, idx) => {
    if (!entry || typeof entry !== "object") return;
    const item = entry as Record<string, unknown>;
    const desc =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : null;
    const qty = parseStrictNumber(item.quantity);
    const unitPrice = parseStrictNumber(item.unit_price);
    const lineTotal = parseStrictNumber(item.line_total);
    if (
      !desc ||
      qty === null ||
      qty <= 0 ||
      unitPrice === null ||
      unitPrice < 0 ||
      lineTotal === null ||
      lineTotal < 0
    ) {
      return;
    }

    const discountAmount =
      item.discount_amount === undefined || item.discount_amount === null
        ? 0
        : parseStrictNumber(item.discount_amount);
    const taxRate =
      item.tax_rate === undefined || item.tax_rate === null
        ? 0
        : parseStrictNumber(item.tax_rate);

    if (
      discountAmount === null ||
      discountAmount < 0 ||
      taxRate === null ||
      taxRate < 0 ||
      taxRate > 100
    ) {
      return;
    }

    clean.push({
      line_number: idx + 1,
      description: desc,
      sku: typeof item.sku === "string" && item.sku.trim() ? item.sku.trim() : null,
      quantity: qty,
      unit: typeof item.unit === "string" && item.unit.trim() ? item.unit.trim() : "NOS",
      unit_price: unitPrice,
      discount_amount: discountAmount,
      tax_rate: taxRate,
      line_total: lineTotal,
    });
  });
  return clean;
}

const VALID_TIERS: ReadonlySet<EnterpriseTier> = new Set([
  "Micro",
  "Small",
  "Medium",
  "Unregistered",
  "Unknown",
]);

const VALID_ACTIVITIES: ReadonlySet<ActivityType> = new Set([
  "Manufacturing",
  "Service",
  "Trader",
  "Mixed_Unverified",
  "Unknown",
]);

function parseGroqAmount(rawAmount: unknown): number | null {
  if (typeof rawAmount === "number") {
    if (!Number.isFinite(rawAmount)) return null;
    const str = String(rawAmount);
    const parsed = parseAmountStructured(rawAmount < 0 ? `(${str.slice(1)})` : str);
    return parsed.status === "ok" ? minorUnitsToRupees(parsed.value.amountMinor) : null;
  }
  if (typeof rawAmount === "string") {
    const parsed = parseAmountStructured(rawAmount);
    return parsed.status === "ok" ? minorUnitsToRupees(parsed.value.amountMinor) : null;
  }
  return null;
}

function parseGroqCreditDays(rawDays: unknown): number | null {
  if (typeof rawDays === "number") {
    if (Number.isInteger(rawDays) && rawDays >= 0 && rawDays <= MAX_CREDIT_TERM_DAYS) {
      return rawDays;
    }
    return null;
  }
  if (typeof rawDays === "string") {
    const parsed = parseCreditTermStructured(rawDays);
    return parsed.status === "ok" ? parsed.value.days : null;
  }
  return null;
}

/**
 * Normalizes and validates raw Groq JSON extraction against deterministic rules
 * so explicit contractual terms, Udyam formats, and classifications are never dropped
 * and missing/ambiguous credit terms are never fabricated as 0 or 45.
 */
export function sanitizeGroqPayload(
  raw: Record<string, unknown>,
  originalText: string
): ExtractInvoiceResponse {
  const warnings: string[] = [];
  const structuredRef = parseInvoiceStructured(originalText);
  const rulesRef = structuredRef.legacy;

  const vendorName =
    typeof raw.vendor_name === "string" && raw.vendor_name.trim()
      ? raw.vendor_name.trim()
      : null;

  const rawUdyam =
    typeof raw.udyam_number === "string" && raw.udyam_number.trim()
      ? raw.udyam_number.trim().toUpperCase()
      : null;

  const resolvedUdyam = rawUdyam ?? rulesRef.data.udyam_number;
  const udyamFormatValid = isValidUdyamFormat(resolvedUdyam);

  if (!resolvedUdyam) {
    warnings.push(
      "No Udyam number extracted; supplier requires manual verification before treating as Eligible."
    );
  } else if (!udyamFormatValid) {
    warnings.push(
      `Extracted Udyam value "${resolvedUdyam}" failed format check (UDYAM-XX-00-0000000).`
    );
  } else {
    warnings.push(
      "Udyam format is valid, but portal verification is still required before marking Eligible."
    );
  }

  const groqTier: EnterpriseTier =
    typeof raw.enterprise_tier === "string" &&
    VALID_TIERS.has(raw.enterprise_tier as EnterpriseTier)
      ? (raw.enterprise_tier as EnterpriseTier)
      : "Unknown";

  const groqActivity: ActivityType =
    typeof raw.activity_type === "string" &&
    VALID_ACTIVITIES.has(raw.activity_type as ActivityType)
      ? (raw.activity_type as ActivityType)
      : "Unknown";

  const enterpriseTier: EnterpriseTier =
    groqTier !== "Unknown" ? groqTier : rulesRef.data.enterprise_tier;
  const activityType: ActivityType =
    groqActivity !== "Unknown" ? groqActivity : rulesRef.data.activity_type;

  if (enterpriseTier === "Unknown") {
    warnings.push(
      "Enterprise tier not confirmed in text; kept as Unknown for human review."
    );
  }
  if (activityType === "Unknown" || activityType === "Mixed_Unverified") {
    warnings.push("Activity type requires human confirmation before marking Eligible.");
  }

  const invoiceNumber =
    typeof raw.invoice_number === "string" && raw.invoice_number.trim()
      ? raw.invoice_number.trim()
      : null;

  const groqAmount = parseGroqAmount(raw.amount);
  const resolvedAmount = groqAmount ?? rulesRef.data.amount;
  if (resolvedAmount === null) {
    warnings.push("Invoice amount missing or ambiguous; please enter amount manually.");
  } else if (resolvedAmount <= 0) {
    warnings.push(
      "Extracted amount is zero or negative; ordinary invoices require a strictly positive amount (> 0)."
    );
  }

  const deliveryDate =
    typeof raw.delivery_date === "string" ? normalizeDateToIso(raw.delivery_date) : null;

  const udyamRegistrationDate =
    typeof raw.udyam_registration_date === "string"
      ? normalizeDateToIso(raw.udyam_registration_date)
      : null;

  const groqCreditDays = parseGroqCreditDays(raw.agreed_credit_days);

  // Deterministic cross-check: preserve explicit 0, never fabricate 0 or 45 when missing,
  // never convert unknown (null) agreement status into false, and never allow Groq to
  // override parser evidence (explicit PO = true, explicit verbal = false, otherwise null).
  const hasWrittenAgreement: boolean | null = rulesRef.data.has_written_agreement;
  const agreedCreditDays: number | null = structuredRef.writtenAgreementExplicitlyNegated
    ? rulesRef.data.agreed_credit_days
    : rulesRef.data.agreed_credit_days !== null
      ? rulesRef.data.agreed_credit_days
      : groqCreditDays;

  if (agreedCreditDays === null) {
    warnings.push(
      "Credit term missing or ambiguous; credit days left blank (null) rather than defaulting to 0 or 45."
    );
  } else if (structuredRef.creditTermCalculabilityReason) {
    warnings.push(structuredRef.creditTermCalculabilityReason);
  }

  const groqDefectDispute = parseStrictBoolean(raw.detected_defect_dispute);
  let detectedDefectDispute = false;
  // H-5: Source-evidence-first policy — positive statutory defect objection
  // requires explicit positive evidence in the source document itself.
  // AI confidence alone must NEVER trigger a statutory objection workflow.
  if (structuredRef.defectObjectionExplicitlyNegated) {
    detectedDefectDispute = false;
    if (groqDefectDispute === true) {
      warnings.push(
        "Source text explicitly negates a defect objection; AI positive objection flag ignored for review."
      );
    }
  } else if (rulesRef.data.detected_defect_dispute) {
    detectedDefectDispute = true;
  } else if (groqDefectDispute === true) {
    detectedDefectDispute = false;
    warnings.push(
      "AI flagged a defect objection without supporting evidence in the source text; kept false pending human review."
    );
  } else if (
    raw.detected_defect_dispute !== undefined &&
    raw.detected_defect_dispute !== null &&
    groqDefectDispute === null
  ) {
    warnings.push(
      "Ambiguous AI defect-objection value ignored; confirm manually if a written objection was submitted."
    );
  }
  // Priority E: Verify AI-supplied defect date & reason against source text —
  // never allow the model to manufacture its own supporting evidence.
  let defectObjectionDate: string | null = null;
  let defectReason: string | null = null;
  if (detectedDefectDispute) {
    if (rulesRef.data.defect_objection_date) {
      defectObjectionDate = rulesRef.data.defect_objection_date;
    } else if (typeof raw.defect_objection_date === "string") {
      const normalizedObjDate = normalizeDateToIso(raw.defect_objection_date);
      const rawDateTrimmed = raw.defect_objection_date.trim();
      if (
        normalizedObjDate &&
        (originalText.includes(normalizedObjDate) ||
          (rawDateTrimmed.length >= 6 &&
            originalText.toLowerCase().includes(rawDateTrimmed.toLowerCase())))
      ) {
        defectObjectionDate = normalizedObjDate;
      } else if (normalizedObjDate) {
        warnings.push(
          "AI-supplied defect objection date could not be verified in source text; left blank for manual confirmation."
        );
      }
    }

    if (rulesRef.data.defect_reason) {
      defectReason = rulesRef.data.defect_reason;
    } else if (typeof raw.defect_reason === "string" && raw.defect_reason.trim()) {
      const candidate = raw.defect_reason.trim();
      if (originalText.toLowerCase().includes(candidate.toLowerCase())) {
        defectReason = candidate;
      } else {
        warnings.push(
          "AI-supplied defect reason was not found verbatim in source text; left blank for manual confirmation."
        );
      }
    }
  }

  const rawPoMatch = originalText.match(
    /(?:PO|Purchase\s+Order)\s*(?:No\.?|Number|#|:)?\s*([A-Z0-9][A-Z0-9\-\/]{2,30})/i
  );
  const groqPoNumber =
    typeof raw.po_number === "string" && raw.po_number.trim()
      ? raw.po_number.trim()
      : null;
  const rawGstin =
    typeof raw.vendor_gstin === "string" &&
    GSTIN_REGEX.test(raw.vendor_gstin.trim().toUpperCase())
      ? raw.vendor_gstin.trim().toUpperCase()
      : null;

  const parseOptionalComponent = (
    field: string,
    rawVal: unknown,
    fallbackVal: number | null | undefined,
    allowNegative = false
  ): number | null => {
    if (rawVal === undefined || rawVal === null || rawVal === "") {
      return fallbackVal ?? null;
    }
    const parsed = parseGroqAmount(rawVal);
    if (parsed === null) {
      warnings.push(
        `Invalid numeric value for ${field} ignored; please verify component breakdown manually.`
      );
      return fallbackVal ?? null;
    }
    // D2: Reject negative GST/charge/subtotal/tax/discount components while keeping round_off signed
    if (!allowNegative && parsed < 0) {
      warnings.push(
        `Negative value for ${field} (${parsed}) is invalid and was rejected; please verify manually.`
      );
      return fallbackVal !== null && fallbackVal !== undefined && fallbackVal >= 0
        ? fallbackVal
        : null;
    }
    return parsed;
  };

  const subtotal = parseOptionalComponent(
    "subtotal",
    raw.subtotal,
    rulesRef.data.subtotal,
    false
  );
  const taxAmount = parseOptionalComponent(
    "tax_amount",
    raw.tax_amount,
    rulesRef.data.tax_amount,
    false
  );
  const cgstAmount = parseOptionalComponent(
    "cgst_amount",
    raw.cgst_amount,
    rulesRef.data.cgst_amount,
    false
  );
  const sgstAmount = parseOptionalComponent(
    "sgst_amount",
    raw.sgst_amount,
    rulesRef.data.sgst_amount,
    false
  );
  const igstAmount = parseOptionalComponent(
    "igst_amount",
    raw.igst_amount,
    rulesRef.data.igst_amount,
    false
  );
  const otherCharges = parseOptionalComponent(
    "other_charges",
    raw.other_charges,
    rulesRef.data.other_charges,
    false
  );
  const roundOff = parseOptionalComponent(
    "round_off",
    raw.round_off,
    rulesRef.data.round_off,
    true
  );
  const discountAmount = parseOptionalComponent(
    "discount_amount",
    raw.discount_amount,
    rulesRef.data.discount_amount,
    false
  );
  const lineItems = sanitizeLineItems(raw.line_items);
  if (Array.isArray(raw.line_items) && raw.line_items.length > lineItems.length) {
    warnings.push(
      `${raw.line_items.length - lineItems.length} malformed line item(s) omitted during validation; please review invoice table.`
    );
  }

  const ALLOWED_BASES = new Set([
    "delivery",
    "acceptance",
    "deemed_acceptance",
    "invoice_date",
    "unknown",
  ]);
  const creditTermBasis =
    structuredRef.creditTermResult.status === "ok"
      ? structuredRef.creditTermResult.value.basis
      : groqCreditDays !== null &&
          typeof raw.credit_term_basis === "string" &&
          ALLOWED_BASES.has(raw.credit_term_basis.trim())
        ? raw.credit_term_basis.trim()
        : "unknown";

  const data: ExtractedInvoiceData = {
    vendor_name: vendorName ?? rulesRef.data.vendor_name,
    udyam_number: resolvedUdyam,
    udyam_format_valid: udyamFormatValid,
    udyam_registration_date:
      udyamRegistrationDate ?? rulesRef.data.udyam_registration_date,
    vendor_gstin: rawGstin,
    enterprise_tier: enterpriseTier,
    activity_type: activityType,
    invoice_number: invoiceNumber ?? rulesRef.data.invoice_number,
    po_number: groqPoNumber ?? rawPoMatch?.[1] ?? null,
    amount: resolvedAmount,
    subtotal,
    tax_amount: taxAmount,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    igst_amount: igstAmount,
    other_charges: otherCharges,
    round_off: roundOff,
    discount_amount: discountAmount,
    currency: "INR",
    delivery_date: deliveryDate ?? rulesRef.data.delivery_date,
    has_written_agreement: hasWrittenAgreement,
    agreed_credit_days: agreedCreditDays,
    credit_term_basis: creditTermBasis,
    line_items: lineItems.length > 0 ? lineItems : undefined,
    detected_defect_dispute: detectedDefectDispute,
    defect_objection_date: detectedDefectDispute ? defectObjectionDate : null,
    defect_reason: detectedDefectDispute ? defectReason : null,
  };

  const filledCore = [
    data.vendor_name,
    data.invoice_number,
    data.amount,
    data.delivery_date,
  ].filter((v) => v !== null).length;

  return {
    data,
    source: "groq",
    confidence:
      filledCore >= 4 && warnings.length === 0
        ? "high"
        : filledCore >= 3
          ? "medium"
          : "low",
    warnings,
  };
}
