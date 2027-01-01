import type { ParseResult } from "./parserTypes.ts";

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1
  ) {
    return false;
  }
  const maxDay = month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Pure calendar date parser returning ISO `YYYY-MM-DD` strings.
 * - Uses explicit days-in-month & leap-year arithmetic (no JS Date constructor).
 * - Never reads system clock, locale, or timezone.
 * - Ambiguous numeric dates where both day and month are <= 12 return `ambiguous_date`.
 * - Two-digit years return `two_digit_year`.
 */
export function parseDateStructured(raw: string | null | undefined): ParseResult<string> {
  if (raw === null || raw === undefined) {
    return { status: "unparsed", value: null, raw: null, reason: "missing" };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { status: "unparsed", value: null, raw, reason: "empty" };
  }

  // ISO YYYY-MM-DD or YYYY/MM/DD (strictly full-string anchored)
  const isoMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return {
        status: "unparsed",
        value: null,
        raw,
        reason: "invalid_calendar_date",
      };
    }
    return { status: "ok", value: formatIsoDate(year, month, day), raw };
  }

  // Month-name forms: DD Month YYYY (e.g. 15 March 2026)
  const dMonY = trimmed.match(
    /^(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[,\s]+(\d{2,4})$/i
  );
  if (dMonY) {
    if (dMonY[3].length === 2) {
      return { status: "ambiguous", value: null, raw, reason: "two_digit_year" };
    }
    if (dMonY[3].length !== 4) {
      return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
    }
    const day = Number(dMonY[1]);
    const month = MONTH_MAP[dMonY[2].toLowerCase()] ?? 0;
    const year = Number(dMonY[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return {
        status: "unparsed",
        value: null,
        raw,
        reason: "invalid_calendar_date",
      };
    }
    return { status: "ok", value: formatIsoDate(year, month, day), raw };
  }

  // Month-name forms: Month DD, YYYY (e.g. March 15, 2026)
  const monDY = trimmed.match(
    /^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})[,\s]+(\d{2,4})$/i
  );
  if (monDY) {
    if (monDY[3].length === 2) {
      return { status: "ambiguous", value: null, raw, reason: "two_digit_year" };
    }
    if (monDY[3].length !== 4) {
      return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
    }
    const month = MONTH_MAP[monDY[1].toLowerCase()] ?? 0;
    const day = Number(monDY[2]);
    const year = Number(monDY[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return {
        status: "unparsed",
        value: null,
        raw,
        reason: "invalid_calendar_date",
      };
    }
    return { status: "ok", value: formatIsoDate(year, month, day), raw };
  }

  // Numeric A/B/YYYY or A-B-YYYY (4-digit year)
  const numeric4 = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (numeric4) {
    const a = Number(numeric4[1]);
    const b = Number(numeric4[2]);
    const year = Number(numeric4[3]);

    if (a <= 12 && b <= 12) {
      return { status: "ambiguous", value: null, raw, reason: "ambiguous_date" };
    }

    let day: number;
    let month: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      day = b;
      month = a;
    } else {
      return {
        status: "unparsed",
        value: null,
        raw,
        reason: "invalid_calendar_date",
      };
    }

    if (!isValidCalendarDate(year, month, day)) {
      return {
        status: "unparsed",
        value: null,
        raw,
        reason: "invalid_calendar_date",
      };
    }
    return { status: "ok", value: formatIsoDate(year, month, day), raw };
  }

  // Two-digit year numeric forms: DD/MM/YY or YY-MM-DD
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{2}$/.test(trimmed)) {
    return { status: "ambiguous", value: null, raw, reason: "two_digit_year" };
  }

  return { status: "unparsed", value: null, raw, reason: "unrecognized_format" };
}
