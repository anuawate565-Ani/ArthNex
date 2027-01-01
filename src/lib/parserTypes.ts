export type ParseStatus = "ok" | "unparsed" | "ambiguous";

export type ParseReason =
  | "missing"
  | "empty"
  | "non_numeric"
  | "unrecognized_format"
  | "ambiguous_separator"
  | "invalid_grouping"
  | "out_of_range"
  | "ambiguous_date"
  | "invalid_calendar_date"
  | "two_digit_year"
  | "non_numeric_term"
  | "ambiguous_term"
  | "unrecognized_basis";

export type ParseResult<T> =
  | {
      status: "ok";
      value: T;
      raw: string;
      reason?: never;
    }
  | {
      status: "unparsed" | "ambiguous";
      value: null;
      raw: string | null;
      reason: ParseReason;
    };

export type CreditTermBasis =
  "unspecified" | "invoice_date" | "receipt" | "acceptance" | "deemed_acceptance";

export interface CreditTerm {
  days: number;
  basis: CreditTermBasis;
}

export interface ParsedAmount {
  amountMinor: number;
}

export class ParseError extends Error {
  readonly status: "unparsed" | "ambiguous";
  readonly reason: ParseReason;
  readonly raw: string | null;

  constructor(
    status: "unparsed" | "ambiguous",
    reason: ParseReason,
    raw: string | null,
    message?: string
  ) {
    super(message ?? `Parse failed (${status}: ${reason})`);
    this.name = "ParseError";
    this.status = status;
    this.reason = reason;
    this.raw = raw;
  }
}

export class CalculationInputError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CalculationInputError";
    this.code = code;
  }
}
