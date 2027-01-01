import type {
  CreditTerm,
  CreditTermBasis,
  ParsedAmount,
  ParseResult,
} from "./parserTypes.ts";

export const MAX_CREDIT_TERM_DAYS = 365;

const NON_NUMERIC_TERM_REGEX =
  /\b(?:payable\s+on\s+demand|due\s+on\s+receipt|immediate(?:ly)?)\b/i;

const RANGE_TERM_REGEX = /\b\d{1,3}\s*[-–to]+\s*\d{1,3}\s*days?\b/i;
const TERM_TOKEN_REGEX =
  /(?:\bnet[-\s]?(\d{1,4})\b(?:\s*days?)?|\b(\d{1,4})\s*days?\b)/gi;

const BASIS_MATCHERS: Array<{ regex: RegExp; basis: CreditTermBasis }> = [
  { regex: /\bfrom\s+the\s+date\s+of\s+invoice\b/i, basis: "invoice_date" },
  { regex: /\bfrom\s+invoice\s+date\b/i, basis: "invoice_date" },
  { regex: /\bfrom\s+the\s+date\s+of\s+receipt\b/i, basis: "receipt" },
  { regex: /\bfrom\s+receipt\b/i, basis: "receipt" },
  { regex: /\bfrom\s+the\s+day\s+of\s+acceptance\b/i, basis: "acceptance" },
  { regex: /\bfrom\s+acceptance\b/i, basis: "acceptance" },
  { regex: /\b(?:from\s+)?deemed\s+acceptance\b/i, basis: "deemed_acceptance" },
];

const UNKNOWN_BASIS_REGEX = /\b(?:from|after)\s+[a-z][a-z\s]{1,40}/i;

/**
 * Pure structured credit-term parser.
 * - Explicit zero (`0 days`, `0 day`, `net 0`) returns ok with days: 0.
 * - Bare numbers without units (`45`) return `unrecognized_format`.
 * - Missing/empty/non-numeric terms never return 0 or 45.
 */
export function parseCreditTermStructured(
  raw: string | null | undefined
): ParseResult<CreditTerm> {
  if (raw === null || raw === undefined) {
    return { status: "unparsed", value: null, raw: null, reason: "missing" };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { status: "unparsed", value: null, raw, reason: "empty" };
  }

  if (NON_NUMERIC_TERM_REGEX.test(trimmed)) {
    return { status: "unparsed", value: null, raw, reason: "non_numeric_term" };
  }

  if (RANGE_TERM_REGEX.test(trimmed)) {
    return { status: "ambiguous", value: null, raw, reason: "ambiguous_term" };
  }

  const matches = [...trimmed.matchAll(TERM_TOKEN_REGEX)];
  if (matches.length > 1) {
    return { status: "ambiguous", value: null, raw, reason: "ambiguous_term" };
  }

  if (matches.length === 0) {
    return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
  }

  const match = matches[0];
  const daysStr = match[1] ?? match[2] ?? "";
  const days = Number(daysStr);
  if (!Number.isInteger(days) || days < 0) {
    return { status: "unparsed", value: null, raw, reason: "non_numeric_term" };
  }

  if (days > MAX_CREDIT_TERM_DAYS) {
    return { status: "ambiguous", value: null, raw, reason: "out_of_range" };
  }

  // Strip the matched term and inspect any trailing basis phrase
  const remainder = trimmed.replace(match[0], "").trim();
  let basis: CreditTermBasis = "unspecified";

  if (remainder.length > 0) {
    let matchedBasis: CreditTermBasis | null = null;
    for (const entry of BASIS_MATCHERS) {
      if (entry.regex.test(remainder)) {
        matchedBasis = entry.basis;
        break;
      }
    }

    if (matchedBasis) {
      basis = matchedBasis;
    } else if (UNKNOWN_BASIS_REGEX.test(remainder)) {
      return { status: "ambiguous", value: null, raw, reason: "unrecognized_basis" };
    }
  }

  return {
    status: "ok",
    value: { days, basis },
    raw,
  };
}

export type CreditTermCalculabilityResult =
  | { calculable: true; days: number; basis: "acceptance" | "deemed_acceptance" }
  | { calculable: false; status: "incomplete"; reason: string };

/**
 * Verifies whether a parsed credit term is safe to feed into MSMED Act Sec. 15
 * acceptance-based statutory deadline calculation.
 * Never treats `unspecified`, `invoice_date`, or `receipt` as `acceptance`.
 */
export function checkCreditTermCalculability(
  term: ParseResult<CreditTerm>
): CreditTermCalculabilityResult {
  if (term.status !== "ok") {
    return {
      calculable: false,
      status: "incomplete",
      reason: `Credit term is ${term.status} (${term.reason}).`,
    };
  }
  if (term.value.basis !== "acceptance" && term.value.basis !== "deemed_acceptance") {
    return {
      calculable: false,
      status: "incomplete",
      reason: `Credit term basis "${term.value.basis}" is not supported for acceptance-based statutory deadline calculation.`,
    };
  }
  return {
    calculable: true,
    days: term.value.days,
    basis: term.value.basis,
  };
}

export type StatutoryInputCheckResult =
  | {
      status: "ok";
      acceptanceDate: string;
      amountMinor: number;
      creditDays: number;
      basis: "acceptance" | "deemed_acceptance";
    }
  | {
      status: "incomplete";
      reason: string;
    };

/**
 * Calculation guard evaluating parsed date, amount, and credit-term inputs
 * before any statutory calculation runs.
 * Rejects non-ok inputs, <= 0 principal, and unsupported credit-term bases.
 */
export function evaluateStatutoryDeadlineInput(
  acceptanceDateResult: ParseResult<string>,
  amountResult: ParseResult<ParsedAmount>,
  creditTermResult: ParseResult<CreditTerm>
): StatutoryInputCheckResult {
  if (acceptanceDateResult.status !== "ok") {
    return {
      status: "incomplete",
      reason: `Date is ${acceptanceDateResult.status} (${acceptanceDateResult.reason}).`,
    };
  }
  if (amountResult.status !== "ok") {
    return {
      status: "incomplete",
      reason: `Amount is ${amountResult.status} (${amountResult.reason}).`,
    };
  }
  if (amountResult.value.amountMinor <= 0) {
    return {
      status: "incomplete",
      reason: "Ordinary invoice principal must be strictly positive (> 0).",
    };
  }
  const termCheck = checkCreditTermCalculability(creditTermResult);
  if (!termCheck.calculable) {
    return {
      status: "incomplete",
      reason: termCheck.reason,
    };
  }
  return {
    status: "ok",
    acceptanceDate: acceptanceDateResult.value,
    amountMinor: amountResult.value.amountMinor,
    creditDays: termCheck.days,
    basis: termCheck.basis,
  };
}
