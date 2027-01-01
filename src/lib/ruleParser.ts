import { minorUnitsToRupees, parseAmountStructured } from "./amountParser.ts";
import {
  checkCreditTermCalculability,
  parseCreditTermStructured,
} from "./creditTermParser.ts";
import { parseDateStructured } from "./dateParser.ts";
import type { CreditTerm, ParsedAmount, ParseResult } from "./parserTypes.ts";
import type {
  ActivityType,
  EnterpriseTier,
  ExtractedInvoiceData,
  ExtractInvoiceResponse,
} from "./types";

export const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$/;
const UDYAM_SEARCH_REGEX = /\bUDYAM-[A-Z]{2}-\d{2}-\d{7}\b/i;
const UDYAM_LOOSE_REGEX = /\bUDYAM-[A-Z0-9-]{4,}\b/i;

export function isValidUdyamFormat(udyam: string | null | undefined): boolean {
  if (!udyam) return false;
  return UDYAM_REGEX.test(udyam.trim().toUpperCase());
}

/**
 * Legacy Option X adapter for date normalization.
 * Returns ISO YYYY-MM-DD when unambiguous and calendar-valid; otherwise null.
 * Never returns today's date or guesses ambiguous DD/MM vs MM/DD.
 */
export function normalizeDateToIso(raw: string | null | undefined): string | null {
  const result = parseDateStructured(raw);
  return result.status === "ok" ? result.value : null;
}

const OPTIONAL_LABEL_CURRENCY_TAG = "(?:\\s*\\(\\s*(?:INR|Rs\\.?|₹)\\s*\\))?";

const PRIMARY_TOTAL_LABEL_REGEX = new RegExp(
  `^(Total\\s+Invoice\\s+Amount|Invoice\\s+Total\\s+Amount|Invoice\\s+Amount\\s+Payable|Total\\s+Invoice|Invoice\\s+Total|Invoice\\s+Amount|Total\\s+Amount\\s+Due|Total\\s+Payable\\s+Amount|Total\\s+Amount\\s+Payable|Due\\s+Amount|Amount\\s+Due|Total\\s+Due|Total\\s+Amount|Grand\\s+Total|Net\\s+Payable|Net\\s+Amount|Net\\s+Total|Total\\s+Payable|Amount\\s+Payable|Payable\\s+Amount|Bill\\s+Total|Bill\\s+Value|Bill\\s+Amount|PO\\s+Total|PO\\s+Value|PO\\s+Amount|Balance\\s+Due)${OPTIONAL_LABEL_CURRENCY_TAG}(.*)$`,
  "i"
);
const SECONDARY_AMOUNT_LABEL_REGEX = new RegExp(
  `^(Amount|Total|Payable)${OPTIONAL_LABEL_CURRENCY_TAG}(.*)$`,
  "i"
);
const NON_TOTAL_AMOUNT_LINE_REGEX =
  /^(?:(?:Discount|CGST|SGST|IGST|TDS|Cess|Paid|Advance|Deposit|Previous|Opening|Closing|Refund(?:able)?|Sub[-\s]?Total|Subtotal|Credit\s+Note|Debit\s+Note|Shipping|Freight|Round\s*Off|Penalty|Cost\s*\/\s*Unit|Unit\s+(?:Cost|Price)|Per\s+Unit)\b|Item(?:\s*(?:No\.?|#)\b|\s*:)|(?:Tax|GST)(?!\s+Invoice\b)\b|(?:Total|Amount)\s+(?:Items?|Qty|Quantity|Units?|Count|Tax(?:es)?|GST|CGST|SGST|IGST|TDS|Discounts?|Paid|Weight|Days?|Rate|Price|Cost(?:\s*\/\s*Unit)?|Per\s+Unit)\b|Amount\s+Paid\b)/i;
const REFERENCE_ID_LINE_REGEX =
  /^(?:Ref(?:erence)?(?:\s*(?:No\.?|Number|#))?|Invoice(?!\s+(?:Amount|Total)\b)(?:\s*(?:No\.?|Number|#|Date))?|Bill(?!\s+(?:Value|Amount|Total)\b)(?:\s*(?:No\.?|Number|#))?|Inv(?:\s*(?:No\.?|Number|#))?|PO(?!\s+(?:Value|Amount|Total)\b)(?:\s*(?:No\.?|Number|#))?|Purchase\s+Order|Order(?:\s*(?:No\.?|Number|#))?|Challan(?:\s*(?:No\.?|Number|#))?|Payment\s+Terms?|Credit\s+(?:Period|Terms?)|Due\s+Date|Due\s*:|Pay\s+(?:By|Date)|Notes?|Remarks?|Supplier|Vendor|GSTIN|PAN|Udyam|ID|Subject|Reason|(?:Delivery|Objection)\s+Date|Date)\b(?:\s*:|\s+|$)/i;
const HEADER_FIELD_LABEL_START_SOURCE =
  "(?:Total\\s+Invoice\\s+Amount|Invoice\\s+Total\\s+Amount|Invoice\\s+Amount\\s+Payable|Total\\s+Invoice|Invoice\\s+Total|Invoice\\s+Amount|Total\\s+Amount\\s+Due|Total\\s+Payable\\s+Amount|Total\\s+Amount\\s+Payable|Due\\s+Amount|Amount\\s+Due|Total\\s+Due|Total\\s+Amount|Grand\\s+Total|Net\\s+Payable|Net\\s+Amount|Net\\s+Total|Total\\s+Payable|Amount\\s+Payable|Payable\\s+Amount|Bill\\s+Total|Bill\\s+Value|Bill\\s+Amount|PO\\s+Total|PO\\s+Value|PO\\s+Amount|Balance\\s+Due|Amount|Total|Payable|Pay\\s+(?:By|Date)|Pay|Due\\s+Date|Due|Payment\\s+Terms?|Credit\\s+(?:Period|Terms?)|Notes?|Remarks?|Ref(?:erence)?(?:\\s*(?:No\\.?|Number|#))?|Invoice(?:\\s*(?:No\\.?|Number|#|Date))?|Bill(?:\\s*(?:No\\.?|Number|#))?|Inv(?:\\s*(?:No\\.?|Number|#))?|PO(?:\\s*(?:No\\.?|Number|#))?|Purchase\\s+Order|Order(?:\\s*(?:No\\.?|Number|#))?|Challan(?:\\s*(?:No\\.?|Number|#))?|GSTIN|PAN|Udyam|ID|Supplier|Vendor|Discount|Tax|GST|CGST|SGST|IGST|TDS|Paid|Refund(?:able)?|Credit\\s+Note|Debit\\s+Note|Shipping|Freight|Round\\s*Off|Previous|Opening|Closing|Advance|Subtotal|Sub[-\\s]?Total|(?:Delivery|Objection)\\s+Date|Date)\\b";
const HEADER_PIPE_SPLIT_REGEX = new RegExp(
  `\\s*\\|\\s*(?=${HEADER_FIELD_LABEL_START_SOURCE})`,
  "i"
);
const HEADER_SEMICOLON_SPLIT_REGEX = new RegExp(
  `\\s*;\\s*(?=${HEADER_FIELD_LABEL_START_SOURCE}\\s*[:\\-])`,
  "i"
);
const HEADER_DASH_SPLIT_REGEX = new RegExp(
  `\\s+[-–—]\\s+(?=${HEADER_FIELD_LABEL_START_SOURCE}\\s*:|Pay\\s+(?:₹|\\b(?:INR|Rs)\\b))`,
  "i"
);
const INLINE_CLAUSE_COMMA_SPLIT_REGEX =
  /,\s*(?=(?:Total\s+(?:Amount|Due|Payable|Invoice)|Grand\s+Total|Net\s+Payable|Payable\b|Amount\s+Due\b|Due\s+Amount\b|Balance\s+Due\b))/i;
const ALLOWED_GST_NOTE_REGEX =
  /\s+\(\s*(?:incl\.?\s*gst|inclusive\s+of\s+gst|inclusive\s+of\s+taxes?|incl\.?\s*of\s*taxes?|with\s+gst|excl\.?\s*gst|exclusive\s+of\s+gst)\s*\)$/i;
const HARMLESS_PROSE_BEFORE_CURRENCY_REGEX =
  /^(?:(?:pay|due|payable|balance|see)\b\s*|\(\s*see\b\s*|:|\s)*$/i;

function splitDocumentIntoSegments(text: string): string[] {
  const segments: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    for (const pipeSeg of trimmedLine.split(HEADER_PIPE_SPLIT_REGEX)) {
      const pipeTrimmed = pipeSeg.trim();
      if (!pipeTrimmed) continue;
      for (const semiSeg of pipeTrimmed.split(HEADER_SEMICOLON_SPLIT_REGEX)) {
        const semiTrimmed = semiSeg.trim();
        if (!semiTrimmed) continue;
        for (const dashSeg of semiTrimmed.split(HEADER_DASH_SPLIT_REGEX)) {
          const dashTrimmed = dashSeg.trim();
          if (!dashTrimmed) continue;
          for (const commaSeg of dashTrimmed.split(INLINE_CLAUSE_COMMA_SPLIT_REGEX)) {
            const seg = commaSeg.trim();
            if (seg) segments.push(seg);
          }
        }
      }
    }
  }
  return segments;
}

function stripAllowlistedAnnotations(rawValue: string): string {
  // Strip allowlisted GST notes first, then at most one sentence-ending period directly after a digit
  return rawValue
    .replace(ALLOWED_GST_NOTE_REGEX, "")
    .replace(/(\d)\.$/, "$1")
    .trimEnd();
}

function unwrapDocumentTypePrefix(seg: string): {
  normalizedSeg: string;
  taxInvoiceDirectAmount: ParseResult<ParsedAmount> | null;
  skipAsDocumentMetadata: boolean;
} {
  const docMatch = seg.match(/^(?:(?:Tax|GST|Commercial|Proforma)\s+Invoice)\b(.*)$/i);
  if (!docMatch) {
    return {
      normalizedSeg: seg,
      taxInvoiceDirectAmount: null,
      skipAsDocumentMetadata: false,
    };
  }
  const rest = (docMatch[1] ?? "").trim();
  if (!rest) {
    return {
      normalizedSeg: seg,
      taxInvoiceDirectAmount: null,
      skipAsDocumentMetadata: true,
    };
  }
  // e.g. "Tax Invoice No: INV-1" or "Tax Invoice Date: 2027-03-01" -> metadata
  if (/^(?:No\.?|Number|#|Date)\b/i.test(rest)) {
    return {
      normalizedSeg: seg,
      taxInvoiceDirectAmount: null,
      skipAsDocumentMetadata: true,
    };
  }
  // e.g. "Tax Invoice: ₹5,000" or "Tax Invoice: Amount: ₹5,000" vs bare "Tax Invoice: 2027"
  const colonRest = rest.match(/^:\s*(.+)$/);
  if (colonRest) {
    const val = (colonRest[1] ?? "").trim();
    if (PRIMARY_TOTAL_LABEL_REGEX.test(val) || SECONDARY_AMOUNT_LABEL_REGEX.test(val)) {
      return {
        normalizedSeg: val,
        taxInvoiceDirectAmount: null,
        skipAsDocumentMetadata: false,
      };
    }
    const cleaned = stripAllowlistedAnnotations(val).trim();
    // Skip INR/RS-prefixed document/reference identifiers after document-type prefixes
    // (e.g., "Tax Invoice: INR-2027-001" or "Tax Invoice: RS-2027-001").
    if (/^(?:INR|Rs\.?)\s*[-–/]\s*\d{2,4}(?:\s*[-–/]\s*\d+)+$/i.test(cleaned)) {
      return {
        normalizedSeg: seg,
        taxInvoiceDirectAmount: null,
        skipAsDocumentMetadata: true,
      };
    }
    // R2: Bare numbers (e.g. "Tax Invoice: 2027", "Commercial Invoice: 4521",
    // "Proforma Invoice: 1234", "Tax Invoice: 101") without currency or amount label
    // are document numbers, not invoice amounts.
    if (!/(?:₹|\b(?:INR|Rs)\b\.?)/i.test(cleaned)) {
      return {
        normalizedSeg: seg,
        taxInvoiceDirectAmount: null,
        skipAsDocumentMetadata: true,
      };
    }
    const parsed = parseAmountStructured(cleaned);
    return {
      normalizedSeg: seg,
      taxInvoiceDirectAmount: parsed,
      skipAsDocumentMetadata: false,
    };
  }
  // e.g. "Tax Invoice Total Amount: ₹5,000"
  const cleanedRest = rest.replace(/^[:;\s-]+/, "").trim();
  if (
    PRIMARY_TOTAL_LABEL_REGEX.test(cleanedRest) ||
    SECONDARY_AMOUNT_LABEL_REGEX.test(cleanedRest)
  ) {
    return {
      normalizedSeg: cleanedRest,
      taxInvoiceDirectAmount: null,
      skipAsDocumentMetadata: false,
    };
  }
  return {
    normalizedSeg: seg,
    taxInvoiceDirectAmount: null,
    skipAsDocumentMetadata: false,
  };
}

function parseLabeledAmountLine(
  trimmedLine: string,
  labelRegex: RegExp,
  isSecondary: boolean
): ParseResult<ParsedAmount> | null {
  const match = trimmedLine.match(labelRegex);
  if (!match) return null;
  const afterLabel = match[2] ?? "";
  if (afterLabel.length > 0 && !/^[\s:-]/.test(afterLabel[0])) {
    return null;
  }

  const colonMatch = afterLabel.match(/^\s*:\s*(.*)$/);
  if (colonMatch) {
    const rawValue = (colonMatch[1] ?? "").trim();
    if (!rawValue) {
      return { status: "unparsed", value: null, raw: "", reason: "empty" };
    }
    if (/^(?:in\b|on\b|upon\b|within\b|at\b|immediately\b|as\s+per\b)/i.test(rawValue)) {
      return null;
    }
    return parseAmountStructured(stripAllowlistedAnnotations(rawValue).trim());
  }

  // Hyphen between label and value (e.g. "Amount - 5000", "Amount - -5000", "Amount-5000")
  // is inherently ambiguous between separator dash and minus sign.
  if (/^\s+-\s+/.test(afterLabel) || /^-\s*\S/.test(afterLabel)) {
    return {
      status: "ambiguous",
      value: null,
      raw: trimmedLine,
      reason: "ambiguous_separator",
    };
  }

  const spaceMatch = afterLabel.match(/^\s+(.*)$/);
  if (!spaceMatch) return null;

  const rawValue = (spaceMatch[1] ?? "").trim();
  if (!rawValue) return null;
  if (/^(?:in\b|on\b|upon\b|within\b|at\b|immediately\b|as\s+per\b)/i.test(rawValue)) {
    return null;
  }
  // For generic secondary labels without ":", ignore sub-labels like "Total Widgets: 5" or "Total Cost/Unit: ₹100"
  if (isSecondary && /^[A-Za-z][A-Za-z\s/]*:/.test(rawValue)) {
    return null;
  }
  return parseAmountStructured(stripAllowlistedAnnotations(rawValue).trim());
}

function resolveLabeledAmountResults(
  results: ParseResult<ParsedAmount>[]
): ParseResult<ParsedAmount> | null {
  if (results.length === 0) return null;
  if (results.length === 1) return results[0];

  const firstAmbiguous = results.find((r) => r.status === "ambiguous");
  if (firstAmbiguous) return firstAmbiguous;

  const firstOk = results.find((r) => r.status === "ok");
  if (
    firstOk &&
    firstOk.status === "ok" &&
    results.every(
      (r) => r.status === "ok" && r.value.amountMinor === firstOk.value.amountMinor
    )
  ) {
    return firstOk;
  }

  return {
    status: "ambiguous",
    value: null,
    raw: results.map((r) => r.raw ?? "").join(" | "),
    reason: "ambiguous_separator",
  };
}

function resolveUnlabeledCandidates(
  candidates: ParseResult<ParsedAmount>[]
): ParseResult<ParsedAmount> {
  if (candidates.length === 0) {
    return parseAmountStructured(null);
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  // Multiple separate unlabeled candidates (even with equal numeric values,
  // e.g. "Item A ₹1,000\nItem B ₹1,000") are ambiguous as a single invoice total.
  return {
    status: "ambiguous",
    value: null,
    raw: candidates.map((c) => c.raw ?? "").join(" | "),
    reason: "ambiguous_separator",
  };
}

function countOpenParens(text: string): number {
  let balance = 0;
  for (const ch of text) {
    if (ch === "(") balance++;
    else if (ch === ")" && balance > 0) balance--;
  }
  return balance;
}

const CURRENCY_ANCHOR_REGEX = /(?:₹|\b(?:INR|Rs)\b\.?)/gi;

function extractUnlabeledSegmentCandidate(seg: string): ParseResult<ParsedAmount> | null {
  CURRENCY_ANCHOR_REGEX.lastIndex = 0;
  const anchors = [...seg.matchAll(CURRENCY_ANCHOR_REGEX)];
  if (anchors.length === 0) {
    // Only capture standalone numeric/malformed-dash-only segments (not bulleted item counts like "— 100 items")
    if (/^(?:[+\s]|(?!-)\p{Pd}|\u2212)+[\d.,]+$/u.test(seg)) {
      return parseAmountStructured(seg);
    }
    return null;
  }

  let nonIdentifierAnchorsOnSeg = 0;
  let segmentResult: ParseResult<ParsedAmount> | null = null;

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const anchorIdx = anchor.index ?? 0;
    const anchorToken = anchor[0] ?? "";
    const nextAnchorIdx =
      i + 1 < anchors.length ? (anchors[i + 1]?.index ?? seg.length) : seg.length;
    const beforeAnchor = seg.slice(0, anchorIdx);
    const afterAnchor = seg.slice(anchorIdx + anchorToken.length, nextAnchorIdx);

    if (
      /[A-Za-z0-9_]$/.test(beforeAnchor) ||
      /[A-Za-z0-9]\s*(?:\p{Pd}|\u2212)\s*$/u.test(beforeAnchor) ||
      (anchorToken !== "₹" && /^(?:\p{Pd}|\u2212)/u.test(afterAnchor)) ||
      /^\s*(?:\p{Pd}|\u2212)\s*[A-Za-z0-9]+\s*(?:\p{Pd}|\u2212)\s*[A-Za-z0-9]+/u.test(
        afterAnchor
      ) ||
      /^\s*\d[\d.,]*\s*(?:\p{Pd}|\u2212)\s*[A-Za-z0-9]+/u.test(afterAnchor)
    ) {
      continue;
    }

    if (nonIdentifierAnchorsOnSeg > 0) {
      return {
        status: "ambiguous",
        value: null,
        raw: seg,
        reason: "ambiguous_separator",
      };
    }
    nonIdentifierAnchorsOnSeg++;

    // Any preceding prose words other than harmless intros (e.g. "USD 500 (INR 41,500)",
    // "Equivalent in usd: (INR 41,500)", "Dollar equivalent (INR 41,500)", "Taxable value (INR 5,000)")
    // must fail closed on the whole segment rather than extracting/inverting an inner parenthesized value.
    if (!HARMLESS_PROSE_BEFORE_CURRENCY_REGEX.test(beforeAnchor)) {
      const trimmedBefore = beforeAnchor.trim();
      const hasStandaloneLeadingSignsOnly = /^(?:[+\-(]|\p{Pd}|\u2212|\s)+$/u.test(
        beforeAnchor
      );
      if (!hasStandaloneLeadingSignsOnly) {
        // Also reject prose-preceded parenthesized expressions (H2) & foreign equivalents (Priority 3)
        if (
          /\d/.test(beforeAnchor) ||
          /(?!-)\p{Pd}|\u2212/u.test(beforeAnchor) ||
          trimmedBefore.includes("(") ||
          /\b[A-Z]{2,5}\b/.test(trimmedBefore) ||
          /\b(?:usd|eur|gbp|chf|cny|nzd|sek|sar|hkd|equivalent|approx|taxable|net)\b/i.test(
            trimmedBefore
          )
        ) {
          return parseAmountStructured(seg);
        }
      }
    }

    // Inline prose dash directly before currency (e.g. "Subtotal - ₹5,000")
    if (
      /^.*\S\s+-\s+$/.test(beforeAnchor) &&
      !/[:,;|(\[]\s*-\s+$/.test(beforeAnchor) &&
      !/^\s*-\s+$/.test(beforeAnchor)
    ) {
      return {
        status: "ambiguous",
        value: null,
        raw: seg,
        reason: "ambiguous_separator",
      };
    }

    const leadingPrefixMatch = beforeAnchor.match(/((?:[+\-(]|\p{Pd}|\u2212)\s*)+$/u);
    const preservedPrefix = leadingPrefixMatch ? leadingPrefixMatch[0] : "";
    const textBeforePrefix = beforeAnchor.slice(
      0,
      beforeAnchor.length - preservedPrefix.length
    );

    // If non-empty prose precedes an opening paren (e.g. "Approx. value (INR 5,000)"),
    // never treat the parens as an accounting negative; fail closed instead.
    if (preservedPrefix.includes("(") && /\S/.test(textBeforePrefix)) {
      return parseAmountStructured(seg);
    }

    let candidateTail = stripAllowlistedAnnotations(afterAnchor);

    // H1: Never strip arbitrary trailing lowercase prose words or qualifiers.
    // Only close an outer "(see Rs. 5,000)" wrapper when balanced against textBeforePrefix,
    // or strip a single trailing sentence period handled by stripAllowlistedAnnotations.
    const numAndSuffixMatch = candidateTail.match(
      /^(\s*(?:[+\-]|\p{Pd}|\u2212)*\s*[,.\d]*\d(?:[.,]\d+)*)(.*)$/u
    );
    if (numAndSuffixMatch) {
      const numPart = numAndSuffixMatch[1] ?? "";
      let trailing = numAndSuffixMatch[2] ?? "";

      if (
        /^\s*\)\s*$/.test(trailing) &&
        !preservedPrefix.includes("(") &&
        countOpenParens(textBeforePrefix) > 0
      ) {
        trailing = "";
      }

      const trimmedTrailing = trailing.trim();
      candidateTail = trimmedTrailing === "" ? numPart : `${numPart}${trailing}`;
    }

    const fullCandidate = `${preservedPrefix}${anchorToken}${candidateTail}`.trim();
    segmentResult = parseAmountStructured(fullCandidate);
  }

  return segmentResult;
}

const COMPETING_PAYMENT_PREFIX_REGEX =
  /^(?:(?:please\s+pay|kindly\s+pay|kindly\s+remit|please\s+remit|amount\s+to\s+pay|payment\s+of|total\s+payable|pay|payable|due|balance|net|remit|settle|settlement|total|amount|grand\s+total)\b[\s:]*|[+\-(]|\p{Pd}|\u2212|\s)*$/iu;

function isCompetingUnlabeledTotalCandidate(seg: string): boolean {
  CURRENCY_ANCHOR_REGEX.lastIndex = 0;
  const firstMatch = CURRENCY_ANCHOR_REGEX.exec(seg);
  if (!firstMatch) {
    return false;
  }
  const beforeAnchor = seg.slice(0, firstMatch.index);
  return COMPETING_PAYMENT_PREFIX_REGEX.test(beforeAnchor);
}

function extractAndParseAmount(text: string): ParseResult<ParsedAmount> {
  const segments = splitDocumentIntoSegments(text);
  const primaryResults: ParseResult<ParsedAmount>[] = [];
  const secondaryResults: ParseResult<ParsedAmount>[] = [];
  const leftoverSegments: string[] = [];

  for (const seg of segments) {
    if (REFERENCE_ID_LINE_REGEX.test(seg) || NON_TOTAL_AMOUNT_LINE_REGEX.test(seg)) {
      continue;
    }

    const { normalizedSeg, taxInvoiceDirectAmount, skipAsDocumentMetadata } =
      unwrapDocumentTypePrefix(seg);
    if (skipAsDocumentMetadata) {
      continue;
    }
    if (taxInvoiceDirectAmount) {
      primaryResults.push(taxInvoiceDirectAmount);
      continue;
    }

    if (
      REFERENCE_ID_LINE_REGEX.test(normalizedSeg) ||
      NON_TOTAL_AMOUNT_LINE_REGEX.test(normalizedSeg)
    ) {
      continue;
    }

    const primaryRes = parseLabeledAmountLine(
      normalizedSeg,
      PRIMARY_TOTAL_LABEL_REGEX,
      false
    );
    if (primaryRes) {
      primaryResults.push(primaryRes);
      continue;
    }

    const secondaryRes = parseLabeledAmountLine(
      normalizedSeg,
      SECONDARY_AMOUNT_LABEL_REGEX,
      true
    );
    if (secondaryRes) {
      secondaryResults.push(secondaryRes);
      continue;
    }

    leftoverSegments.push(normalizedSeg);
  }

  const combinedLabeled = [...primaryResults, ...secondaryResults];
  const resolvedLabeled = resolveLabeledAmountResults(combinedLabeled);

  if (resolvedLabeled) {
    // R1: Only check leftover segments that represent competing payment/total candidates
    // (e.g. "Rs. 5,000; Total: ₹6,000" or "Pay Rs. 6,000\nTotal Amount: ₹5,000"),
    // NOT itemized lines ("Item A ₹1,000", "Consulting Fee ₹2,000", "Deposit ₹1,000").
    if (resolvedLabeled.status === "ok") {
      const competingCandidates: ParseResult<ParsedAmount>[] = [];
      for (const seg of leftoverSegments) {
        if (!isCompetingUnlabeledTotalCandidate(seg)) continue;
        const res = extractUnlabeledSegmentCandidate(seg);
        if (res) {
          competingCandidates.push(res);
        }
      }
      if (competingCandidates.length > 0) {
        const agrees = competingCandidates.every(
          (u) =>
            u.status === "ok" && u.value.amountMinor === resolvedLabeled.value.amountMinor
        );
        if (!agrees) {
          return {
            status: "ambiguous",
            value: null,
            raw: `${competingCandidates.map((u) => u.raw ?? "").join(" | ")} | ${resolvedLabeled.raw}`,
            reason: "ambiguous_separator",
          };
        }
      }
    }
    return resolvedLabeled;
  }

  const unlabeledCandidates: ParseResult<ParsedAmount>[] = [];
  for (const seg of leftoverSegments) {
    const res = extractUnlabeledSegmentCandidate(seg);
    if (res) {
      unlabeledCandidates.push(res);
    }
  }

  return resolveUnlabeledCandidates(unlabeledCandidates);
}

function parseAmount(text: string): number | null {
  const res = extractAndParseAmount(text);
  return res.status === "ok" ? minorUnitsToRupees(res.value.amountMinor) : null;
}

function extractCreditTermFragment(text: string): string | null {
  const labeled = text.match(
    /(?:Payment\s+Terms?|Credit\s+(?:Period|Terms?))\s*[:\-]\s*([^\n\r]+)/i
  );
  if (labeled?.[1]) {
    return labeled[1].trim();
  }

  const nonNumeric = text.match(
    /\b(?:payable\s+on\s+demand|due\s+on\s+receipt|immediate(?:ly)?)\b/i
  );
  if (nonNumeric?.[0]) {
    return nonNumeric[0].trim();
  }

  const rangeMatch = text.match(/\b\d{1,3}\s*[-–to]+\s*\d{1,3}\s*days?\b/i);
  if (rangeMatch?.[0]) {
    return rangeMatch[0].trim();
  }

  const netMatch = text.match(
    /\bnet[-\s]?\d{1,4}(?:\s*days?)?(?:\s+(?:from|after)\s+[^\n\r,;()]+)?/i
  );
  if (netMatch?.[0]) {
    return netMatch[0].trim();
  }

  return null;
}

function extractEnterpriseTier(text: string): EnterpriseTier {
  if (/\b(?:unregistered|non-?udyam|no udyam)\b/i.test(text)) {
    return "Unregistered";
  }
  if (
    /\b(?:micro\s+enterprise|category\s*[:\-]?\s*micro|tier\s*[:\-]?\s*micro|\bmicro\b(?=\s+(?:manufacturing|service|supplier|vendor|msme|unit)))\b/i.test(
      text
    )
  ) {
    return "Micro";
  }
  if (
    /\b(?:small\s+enterprise|category\s*[:\-]?\s*small|tier\s*[:\-]?\s*small|\bsmall\b(?=\s+(?:manufacturing|service|supplier|vendor|msme|unit)))\b/i.test(
      text
    )
  ) {
    return "Small";
  }
  if (
    /\b(?:medium\s+enterprise|category\s*[:\-]?\s*medium|tier\s*[:\-]?\s*medium|\bmedium\b(?=\s+(?:manufacturing|service|supplier|vendor|msme|unit)))\b/i.test(
      text
    )
  ) {
    return "Medium";
  }
  return "Unknown";
}

function extractActivityType(text: string): ActivityType {
  const hasMfg = /\b(?:manufacturing|manufacturer)\b/i.test(text);
  const hasService = /\b(?:services?|service\s+provider|job\s+work)\b/i.test(text);
  const hasTrader = /\b(?:trader|trading|wholesale|retail(?:er)?)\b/i.test(text);

  const matches = [hasMfg, hasService, hasTrader].filter(Boolean).length;
  if (matches > 1) return "Mixed_Unverified";
  if (hasTrader) return "Trader";
  if (hasMfg) return "Manufacturing";
  if (hasService) return "Service";
  return "Unknown";
}

export interface StructuredInvoiceParse {
  amountResult: ParseResult<ParsedAmount>;
  deliveryDateResult: ParseResult<string>;
  udyamDateResult: ParseResult<string>;
  creditTermResult: ParseResult<CreditTerm>;
  creditTermCalculable: boolean;
  creditTermCalculabilityReason: string | null;
  writtenAgreementExplicitlyNegated: boolean;
  defectObjectionExplicitlyNegated: boolean;
  legacy: ExtractInvoiceResponse;
}

const DEFECT_SIGNAL_REGEX =
  /\b(?:defect\s+objection|quality\s+rejection|rejection\s+memo|non[-\s]?conformance|rejected\s+lot|tolerance\s+deviation|written\s+objection|defective\s+goods)\b/i;

const DEFECT_TRAILING_NEGATION_REGEX =
  /\b(?:defect\s+objection|quality\s+rejection|rejection\s+memo|non[-\s]?conformance|rejected\s+lot|tolerance\s+deviation|written\s+objection|defective\s+goods)\b\s*(?::|-|\bis\b|\bwas\b|\bhas\b|\bhave\b)?\s*(?:not\s+(?:been\s+)?(?:raised|submitted|filed|logged|received|applicable|found|reported|noted)|no|none|nil|n\/a|absent|false)\b/i;

const DEFECT_LEADING_NEGATION_REGEX =
  /(?:^|[\s,(;])(?:no|not|without|zero|nil|never|haven'?t|hasn'?t|did\s+not|was\s+not|were\s+not)\s+(?:evidence\s+of\s+|any\s+|a\s+|an\s+|formal\s+|written\s+|timely\s+){0,3}$/i;

const DEFECT_CONDITIONAL_POLICY_REGEX =
  /\b(?:if\s+(?:any|there\s+is|buyer|we)|in\s+case\s+of|in\s+the\s+event\s+of|may\s+(?:raise|submit|file)|must\s+be\s+(?:raised|submitted)|should\s+be\s+(?:raised|submitted)|right\s+to\s+(?:raise|object)|subject\s+to|within\s+15\s+days\s+of\s+delivery)\b/i;

/**
 * Semantic defect-objection detector respecting explicit negation AND
 * conditional policy language (BUG-12 / Priority E).
 */
export function detectDefectObjectionSignal(text: string): {
  detected: boolean;
  explicitlyNegated: boolean;
} {
  const segments = text
    .split(/[\r\n.;!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let foundPositive = false;
  let foundNegated = false;

  for (const seg of segments) {
    if (!DEFECT_SIGNAL_REGEX.test(seg)) continue;

    if (DEFECT_TRAILING_NEGATION_REGEX.test(seg)) {
      foundNegated = true;
      continue;
    }

    const match = DEFECT_SIGNAL_REGEX.exec(seg);
    if (!match) continue;
    const prefix = seg.slice(Math.max(0, match.index - 65), match.index);
    if (DEFECT_LEADING_NEGATION_REGEX.test(prefix)) {
      foundNegated = true;
      continue;
    }

    // Do not treat conditional policy clauses as confirmed defect objections
    if (DEFECT_CONDITIONAL_POLICY_REGEX.test(seg)) {
      continue;
    }

    foundPositive = true;
  }

  return {
    detected: foundPositive,
    explicitlyNegated: !foundPositive && foundNegated,
  };
}

/**
 * Structured parser preserving full ParseResult metadata (status, reason,
 * raw input, amountMinor, and CreditTerm basis) alongside the legacy response.
 */
export function parseInvoiceStructured(rawText: string): StructuredInvoiceParse {
  const text = rawText.trim();
  const warnings: string[] = [];

  const vendorMatch = text.match(
    /(?:Vendor|Supplier|Seller|From|Billed\s+By)\s*(?:Name)?\s*[:\-]\s*([^\n\r(|]+?)(?:\s*\(|\s*\||$|\r?\n)/i
  );
  const msMatch = text.match(
    /\bM\/s\.?\s+([A-Z][A-Za-z0-9&.,\s-]{2,60}?)(?:\r?\n|,|\(|$)/
  );
  const vendorName = (vendorMatch?.[1] ?? msMatch?.[1] ?? "").trim() || null;

  const exactUdyam = text.match(UDYAM_SEARCH_REGEX)?.[0]?.toUpperCase() ?? null;
  const looseUdyam = !exactUdyam ? (text.match(UDYAM_LOOSE_REGEX)?.[0] ?? null) : null;
  const udyamNumber = exactUdyam ?? looseUdyam;
  const udyamFormatValid = isValidUdyamFormat(udyamNumber);

  if (!udyamNumber) {
    warnings.push(
      "No Udyam registration number detected; supplier eligibility remains Pending Verification."
    );
  } else if (!udyamFormatValid) {
    warnings.push(
      `Detected Udyam text "${udyamNumber}" does not match UDYAM-XX-00-0000000 format.`
    );
  } else {
    warnings.push(
      "Udyam format is syntactically valid, but portal verification is still required before marking Eligible."
    );
  }

  const udyamDateMatch = text.match(
    /(?:Udyam\s+(?:Reg(?:istration)?|Effective)\s+Date|Registered\s+On)\s*[:\-]\s*([^\n\r]+)/i
  );
  const udyamDateResult = parseDateStructured(udyamDateMatch?.[1] ?? null);
  const udyamRegistrationDate =
    udyamDateResult.status === "ok" ? udyamDateResult.value : null;

  const enterpriseTier = extractEnterpriseTier(text);
  if (enterpriseTier === "Unknown") {
    warnings.push(
      "Enterprise tier (Micro/Small/Medium) not explicitly stated; left as Unknown."
    );
  }

  const activityType = extractActivityType(text);
  if (activityType === "Unknown") {
    warnings.push(
      "Major activity (Manufacturing/Service/Trader) not explicitly stated; left as Unknown."
    );
  } else if (activityType === "Mixed_Unverified") {
    warnings.push(
      "Multiple activity keywords detected; marked Mixed_Unverified for manual review."
    );
  }

  const invMatch = text.match(
    /(?:Invoice\s*(?:No\.?|Number|#)|Bill\s*(?:No\.?|#)|Inv\s*(?:No\.?|#)|Ref(?:erence)?\s*(?:No\.?|#))\s*[:\-]?\s*([A-Z0-9][A-Z0-9/_-]{2,30})/i
  );
  const invoiceNumber = invMatch?.[1]?.trim() ?? null;

  const amountResult = extractAndParseAmount(text);
  // AUD-L-01: Reject negative amounts in rule-only invoice parsing so a negative
  // figure is never passed through as an ordinary invoice amount.
  const isNegativeAmount =
    amountResult.status === "ok" && amountResult.value.amountMinor < 0;
  const amount =
    amountResult.status === "ok" && !isNegativeAmount
      ? minorUnitsToRupees(amountResult.value.amountMinor)
      : null;

  if (amountResult.status !== "ok") {
    warnings.push(
      `Invoice amount ${amountResult.status} (${amountResult.reason}); please enter amount manually.`
    );
  } else if (isNegativeAmount) {
    warnings.push(
      "Extracted amount is negative and was rejected; ordinary invoices require a strictly positive amount (> 0)."
    );
  } else if (amountResult.value.amountMinor === 0) {
    warnings.push(
      "Extracted amount is zero; ordinary invoices require a strictly positive amount (> 0)."
    );
  }

  const deliveryMatch = text.match(
    /(?:Delivery\s+Date|Date\s+of\s+Delivery|Delivered\s+On|Challan\s+Date|Goods\s+Received(?:\s+On)?|Supply\s+Date)\s*[:\-]\s*([^\n\r;|]+)/i
  );
  const fallbackDateMatch = text.match(/(?:Invoice\s+Date|Date)\s*[:\-]\s*([^\n\r;|]+)/i);
  const rawDateCandidate = deliveryMatch?.[1] ?? fallbackDateMatch?.[1] ?? null;
  const deliveryDateResult = parseDateStructured(rawDateCandidate);
  const deliveryDate =
    deliveryDateResult.status === "ok" ? deliveryDateResult.value : null;

  if (deliveryDateResult.status !== "ok") {
    warnings.push(
      `Delivery / acceptance date ${deliveryDateResult.status} (${deliveryDateResult.reason}); please enter delivery date manually.`
    );
  }

  // Credit terms: never fabricate 0 or 45 for missing or unwritten orders
  const hasExplicitNoAgreement =
    /\b(?:no\s+written\s+agreement|verbal\s+order|oral\s+order|unwritten\s+order|phone\s+order)\b/i.test(
      text
    );
  const creditTermFragment = extractCreditTermFragment(text);
  const creditTermResult = parseCreditTermStructured(creditTermFragment);

  const hasWrittenContext =
    !hasExplicitNoAgreement &&
    /\b(?:purchase\s+order|PO\b|written\s+agreement|contract|agreement)\b/i.test(text);

  const hasWrittenAgreement: boolean | null = hasExplicitNoAgreement
    ? false
    : hasWrittenContext
      ? true
      : null;

  const agreedCreditDays =
    creditTermResult.status === "ok" ? creditTermResult.value.days : null;

  const calculability = checkCreditTermCalculability(creditTermResult);
  if (creditTermResult.status !== "ok") {
    warnings.push(
      hasExplicitNoAgreement
        ? "Unwritten/verbal order detected without explicit numeric credit term; credit days left blank (null) rather than defaulting to 0 or 45."
        : `Credit term ${creditTermResult.status} (${creditTermResult.reason}); credit days left blank (null) rather than defaulting to 0 or 45.`
    );
  } else if (!calculability.calculable) {
    warnings.push(calculability.reason);
  }

  const defectSignal = detectDefectObjectionSignal(text);
  const detectedDefectDispute = defectSignal.detected;

  const extractOptionalLabeledAmount = (
    labelPattern: RegExp,
    fieldLabel: string,
    allowNegative = false
  ): number | null => {
    const flags = labelPattern.flags.includes("g")
      ? labelPattern.flags
      : `${labelPattern.flags}g`;
    const globalPattern = new RegExp(labelPattern.source, flags);
    const matches = Array.from(text.matchAll(globalPattern));
    if (matches.length === 0) return null;

    const validValues: number[] = [];
    let hadInvalid = false;

    for (const match of matches) {
      const raw = match[1]?.trim();
      if (!raw) continue;

      const cleaned = stripAllowlistedAnnotations(raw);

      // DEF-04: Distinguish unambiguous negative values (e.g. "CGST -90") from
      // ambiguous hyphen separators before currency/digits (e.g. "Subtotal - ₹1,000").
      if (!allowNegative && /^[-\u2212\u2013]\s+(?:₹|\$|inr\b|rs\.?|\d)/i.test(cleaned)) {
        hadInvalid = true;
        warnings.push(
          `Ambiguous hyphen separator for ${fieldLabel} ("${raw}") — rejected; use ":" or "=" if the amount is positive and verify manually.`
        );
        continue;
      }

      const candidate = allowNegative
        ? cleaned.replace(/^\+(?=\s*(?:[₹$\d]|inr\b|rs\.?))/i, "")
        : cleaned;
      const parsed = parseAmountStructured(candidate);

      if (parsed.status !== "ok") {
        hadInvalid = true;
        warnings.push(
          `Could not reliably parse ${fieldLabel} ("${raw}") — ${parsed.reason}; left blank for manual review.`
        );
        continue;
      }

      const rupees = minorUnitsToRupees(parsed.value.amountMinor);
      // R3-M-03: Reject negative GST/charge/subtotal/tax/discount values cleanly
      // with an explicit warning; never silently flip sign to positive.
      if (!allowNegative && rupees < 0) {
        hadInvalid = true;
        warnings.push(
          `Extracted negative value for ${fieldLabel} (${rupees}) is invalid and was rejected; please verify manually.`
        );
        continue;
      }
      validValues.push(rupees === 0 ? 0 : rupees);
    }

    if (hadInvalid || validValues.length === 0) {
      if (hadInvalid && validValues.length > 0) {
        warnings.push(
          `Conflicting or invalid duplicate ${fieldLabel} lines detected; left blank for manual review.`
        );
      }
      return null;
    }

    const first = validValues[0];
    const hasConflict = validValues.some((v) => Math.abs(v - first) > 0.001);
    if (hasConflict) {
      warnings.push(
        `Conflicting ${fieldLabel} values detected (${validValues.join(", ")}); left blank for manual review.`
      );
      return null;
    }

    return first;
  };

  // R3-M-03: Use `[:=]` or whitespace as separator (never `-`) so colon-less lines
  // like "CGST -500" or "Discount -100" never swallow the minus sign as a separator.
  const subtotal = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*(?:Sub[-\s]?Total|Taxable\s+(?:Value|Amount))(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "subtotal"
  );
  const taxAmount = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*(?:Total\s+(?:Tax|GST)|Tax\s+Amount|GST\s+Amount)(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "tax_amount"
  );
  const cgstAmount = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*CGST(?:\s*@?\s*\d+(?:\.\d+)?%?)?(?:\s+Amount)?(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "cgst_amount"
  );
  const sgstAmount = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*SGST(?:\s*@?\s*\d+(?:\.\d+)?%?)?(?:\s+Amount)?(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "sgst_amount"
  );
  const igstAmount = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*IGST(?:\s*@?\s*\d+(?:\.\d+)?%?)?(?:\s+Amount)?(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "igst_amount"
  );
  const otherCharges = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*(?:Other\s+Charges|Freight|Shipping(?:\s+Charges)?|Packaging(?:\s+Charges)?)(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "other_charges"
  );
  // D1 / DEF-04: Never consume '-' as an optional separator on colon-less "Round Off -0.50";
  // accept single leading '+' with optional whitespace ("Round Off +0.50" / "Round Off: + 0.50")
  // while rejecting "+-0.50" / "++0.50" and flagging malformed/conflicting duplicates.
  const roundOff = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*Round(?:ing)?\s*[-\s]?Off(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "round_off",
    true
  );
  const discountAmount = extractOptionalLabeledAmount(
    /(?:^|[\r\n|;])\s*(?:Less\s+)?Discount(?:\s+Amount)?(?:\s*[:=]\s*|\s+)([^\r\n|;]+)/i,
    "discount_amount"
  );

  let defectObjectionDate: string | null = null;
  let defectReason: string | null = null;
  if (detectedDefectDispute) {
    const objDateMatch = text.match(
      /(?:Objection\s+Date|Rejection\s+Date|Dispute\s+Date|Raised\s+On|Email\s+Date)\s*[:\-]\s*([^\n\r;]+)/i
    );
    defectObjectionDate = normalizeDateToIso(objDateMatch?.[1]);

    const reasonMatch =
      text.match(/(?:Defect\s+Reason|Rejection\s+Reason|Reason)\s*[:\-]\s*([^\n\r]+)/i) ??
      text.match(/(?:Issue|Subject)\s*[:\-]\s*([^\n\r]+)/i);
    // Priority E: Do NOT fabricate a default reason string when source text omits it
    defectReason = reasonMatch?.[1]?.trim() || null;
  }

  // Explicit machine-readable supplier line format. Ambiguous prose remains unparsed.
  const lines = [
    ...rawText.matchAll(
      /^Item\s*:\s*([^|\n]+)\|([^|\n]+)\|([\d.]+)\|([^|\n]+)\|([\d.]+)\|([\d.]+)\|([\d.]+)\s*$/gim
    ),
  ]
    .map((m, index) => ({
      line_number: index + 1,
      sku: m[1].trim(),
      description: m[2].trim(),
      quantity: Number(m[3]),
      unit: m[4].trim(),
      unit_price: Number(m[5]),
      discount_amount: 0,
      tax_rate: Number(m[6]),
      line_total: Number(m[7]),
    }))
    .filter(
      (l) =>
        Number.isFinite(l.quantity) &&
        l.quantity > 0 &&
        Number.isFinite(l.unit_price) &&
        Number.isFinite(l.line_total) &&
        l.tax_rate <= 100
    );
  const data: ExtractedInvoiceData = {
    po_number:
      rawText.match(
        /^(?:Purchase Order|PO)(?: No\.?| Number| #)?\s*:\s*([^\s|]+)\s*$/im
      )?.[1] ?? null,
    ...(lines.length ? { line_items: lines } : {}),
    vendor_name: vendorName,
    udyam_number: udyamNumber,
    udyam_format_valid: udyamFormatValid,
    udyam_registration_date: udyamRegistrationDate,
    enterprise_tier: enterpriseTier,
    activity_type: activityType,
    invoice_number: invoiceNumber,
    amount,
    subtotal,
    tax_amount: taxAmount,
    cgst_amount: cgstAmount,
    sgst_amount: sgstAmount,
    igst_amount: igstAmount,
    other_charges: otherCharges,
    round_off: roundOff,
    discount_amount: discountAmount,
    delivery_date: deliveryDate,
    has_written_agreement: hasWrittenAgreement,
    agreed_credit_days: agreedCreditDays,
    detected_defect_dispute: detectedDefectDispute,
    defect_objection_date: defectObjectionDate,
    defect_reason: defectReason,
  };

  const filledCore = [vendorName, invoiceNumber, amount, deliveryDate].filter(
    (v) => v !== null
  ).length;
  const confidence = filledCore >= 4 ? "medium" : "low";

  return {
    amountResult,
    deliveryDateResult,
    udyamDateResult,
    creditTermResult,
    creditTermCalculable: calculability.calculable,
    creditTermCalculabilityReason: calculability.calculable ? null : calculability.reason,
    writtenAgreementExplicitlyNegated: hasExplicitNoAgreement,
    defectObjectionExplicitlyNegated: defectSignal.explicitlyNegated,
    legacy: {
      data,
      source: "rules_fallback",
      confidence,
      warnings,
    },
  };
}

export function parseInvoiceWithRules(rawText: string): ExtractInvoiceResponse {
  return parseInvoiceStructured(rawText).legacy;
}

// Keep legacy internal helper reachable for parity checks if needed
export { parseAmount };
