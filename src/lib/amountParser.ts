import type { ParsedAmount, ParseResult } from "./parserTypes.ts";

/**
 * Maximum supported amount in minor units (paise), aligned with PostgreSQL
 * `numeric(14,2)` (999,999,999,999.99 INR = 99,999,999,999,999 paise),
 * which is strictly below Number.MAX_SAFE_INTEGER (9,007,199,254,740,991).
 */
export const MAX_SUPPORTED_AMOUNT_MINOR = BigInt("99999999999999");

const CURRENCY_PREFIX_REGEX = /^(?:₹\s*|(?:INR|Rs\.?)(?:\s+|(?=\d)))/i;
const WESTERN_GROUP_REGEX = /^\d{1,3}(?:,\d{3})+$/;
const INDIAN_GROUP_REGEX = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const UNGROUPED_REGEX = /^\d+$/;

function isValidIntegerGrouping(intPart: string): boolean {
  if (!intPart) return false;
  if (!intPart.includes(",")) {
    return UNGROUPED_REGEX.test(intPart);
  }
  return WESTERN_GROUP_REGEX.test(intPart) || INDIAN_GROUP_REGEX.test(intPart);
}

/**
 * Pure structured amount parser returning integer minor units (paise).
 * Uses BigInt arithmetic for assembly; never uses floating-point math.
 *
 * Explicit parsing decision:
 * - "1,234" (comma followed by 3 digits and no period) is treated as grouping -> 123400 paise.
 * - "1,500,50" or "1500,50" or "1.234,56" -> ambiguous / invalid grouping.
 * - "0.00" -> ok, amountMinor: 0 (distinct from missing/empty).
 */
export function parseAmountStructured(
  raw: string | null | undefined
): ParseResult<ParsedAmount> {
  if (raw === null || raw === undefined) {
    return { status: "unparsed", value: null, raw: null, reason: "missing" };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { status: "unparsed", value: null, raw, reason: "empty" };
  }

  // Reject combined negative-parenthesis or any non-ASCII Unicode dash/minus forms before stripping
  if (
    /^-\s*\(/.test(trimmed) ||
    /^\(\s*-/.test(trimmed) ||
    /(?:(?!-)\p{Pd}|\u2212)/u.test(trimmed)
  ) {
    return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
  }

  let body = trimmed;
  let isNegative = false;

  if (body.startsWith("(") && body.endsWith(")")) {
    isNegative = true;
    body = body.slice(1, -1).trim();
    if (
      body.startsWith("-") ||
      body.startsWith("+") ||
      body.includes("(") ||
      body.includes(")")
    ) {
      return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
    }
  } else if (body.startsWith("-")) {
    isNegative = true;
    body = body.slice(1).trim();
    if (body.startsWith("-") || body.startsWith("+") || body.startsWith("(")) {
      return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
    }
  }

  body = body.replace(CURRENCY_PREFIX_REGEX, "").trim();
  if (!isNegative && body.startsWith("-")) {
    isNegative = true;
    body = body.slice(1).trim();
    if (body.startsWith("-") || body.startsWith("+")) {
      return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
    }
  }
  if (body.length === 0) {
    return { status: "unparsed", value: null, raw, reason: "non_numeric" };
  }

  // Must contain only digits, commas, dots (no letters or extra symbols)
  if (!/^[\d.,]+$/.test(body)) {
    const hasDigits = /\d/.test(body);
    return {
      status: "unparsed",
      value: null,
      raw,
      reason: hasDigits ? "unrecognized_format" : "non_numeric",
    };
  }

  // Ambiguous European decimal comma or comma-decimal without period:
  // e.g. "1.234,56" or "1500,50" (comma followed by 1-2 digits at end)
  if (/^\d+(?:\.\d{3})*,\d{1,2}$/.test(body)) {
    return { status: "ambiguous", value: null, raw, reason: "ambiguous_separator" };
  }

  const dotParts = body.split(".");
  if (dotParts.length > 2) {
    return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
  }

  const intPart = dotParts[0] ?? "";
  const fracPart = dotParts.length === 2 ? (dotParts[1] ?? "") : null;

  if (fracPart !== null && !/^\d{1,2}$/.test(fracPart)) {
    return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
  }

  if (intPart.includes(",,") || intPart.startsWith(",") || intPart.endsWith(",")) {
    return { status: "unparsed", value: null, raw, reason: "invalid_grouping" };
  }

  if (!isValidIntegerGrouping(intPart)) {
    return { status: "unparsed", value: null, raw, reason: "invalid_grouping" };
  }

  const intDigits = intPart.replace(/,/g, "");
  const fracDigits = fracPart === null ? "00" : fracPart.padEnd(2, "0");

  const minorBig = BigInt(intDigits) * BigInt(100) + BigInt(fracDigits);
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (minorBig > MAX_SUPPORTED_AMOUNT_MINOR || minorBig > maxSafe) {
    return { status: "unparsed", value: null, raw, reason: "out_of_range" };
  }

  const signedMinor =
    isNegative && minorBig > BigInt(0) ? -Number(minorBig) : Number(minorBig);
  if (!Number.isSafeInteger(signedMinor)) {
    return { status: "unparsed", value: null, raw, reason: "out_of_range" };
  }

  return {
    status: "ok",
    value: { amountMinor: signedMinor },
    raw,
  };
}

/**
 * Explicit conversion boundary from integer minor units (paise) to legacy
 * IEEE-754 rupee numbers. Note: JavaScript `number` values are binary64 floats
 * and are not exact base-10 decimals for fractional paise.
 */
export function minorUnitsToRupees(amountMinor: number): number {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError("amountMinor must be a safe integer");
  }
  const sign = amountMinor < 0 ? "-" : "";
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return Number(`${sign}${whole}.${frac}`);
}
