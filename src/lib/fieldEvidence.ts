import type { ExtractedInvoiceData } from "./types.ts";

export interface FieldEvidence {
  field: string;
  original: string | null;
  reviewed: string;
  excerpt: string | null;
  offset: number | null;
  page: number | null;
  confidence?: "exact" | "normalized" | "unavailable";
  source?: "extracted" | "reviewed" | "unavailable";
}

interface SpanMatch {
  page: number | null;
  offset: number;
  excerpt: string;
  confidence: "exact" | "normalized";
}

const NUMERIC_FIELDS = new Set([
  "amount",
  "subtotal",
  "tax_amount",
  "cgst_amount",
  "sgst_amount",
  "igst_amount",
  "other_charges",
  "round_off",
  "discount_amount",
]);

function findUniqueExactMatch(
  needle: string,
  pages: string[],
  pdf: boolean
): SpanMatch | null {
  if (!needle || needle.length <= 1) return null;
  const matches: SpanMatch[] = [];
  for (const [index, text] of pages.entries()) {
    for (
      let pos = text.indexOf(needle);
      pos >= 0;
      pos = text.indexOf(needle, pos + needle.length)
    ) {
      if (
        /[\p{L}\p{N}]/u.test(text[pos - 1] ?? "") ||
        /[\p{L}\p{N}]/u.test(text[pos + needle.length] ?? "")
      ) {
        continue;
      }
      matches.push({
        page: pdf ? index + 1 : null,
        offset: pos,
        excerpt: text.slice(Math.max(0, pos - 24), pos + needle.length + 24),
        confidence: "exact",
      });
      if (matches.length > 1) return null;
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function findUniqueNormalizedNumberMatch(
  targetNum: number,
  pages: string[],
  pdf: boolean
): SpanMatch | null {
  if (!Number.isFinite(targetNum)) return null;
  const targetAbs = Math.abs(targetNum);
  const re =
    /(?:(?:₹|INR|Rs\.?)\s*)?-?\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|-?\d+(?:\.\d{1,2})?/gi;
  const matches: SpanMatch[] = [];

  for (const [index, text] of pages.entries()) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const rawToken = m[0];
      const cleaned = rawToken.replace(/^(?:₹|INR|Rs\.?)\s*/i, "").replace(/,/g, "");
      const parsed = Number(cleaned);
      if (!Number.isFinite(parsed)) continue;
      if (Math.abs(parsed - targetNum) < 0.005 || (targetNum === 0 && parsed === 0)) {
        if (targetAbs >= 0) {
          // Ensure token isn't embedded inside an alphanumeric identifier (e.g. INV-2027-001)
          const before = text[m.index - 1] ?? "";
          const after = text[m.index + rawToken.length] ?? "";
          if (/[\p{L}\p{N}]/u.test(before) || /[\p{L}\p{N}]/u.test(after)) continue;
          matches.push({
            page: pdf ? index + 1 : null,
            offset: m.index,
            excerpt: text.slice(
              Math.max(0, m.index - 24),
              m.index + rawToken.length + 24
            ),
            confidence: "normalized",
          });
          if (matches.length > 1) return null;
        }
      }
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

function locateSingleValue(
  field: string,
  value: unknown,
  pages: string[],
  pdf: boolean
): FieldEvidence {
  const original = value == null ? null : String(value);
  let match: SpanMatch | null = null;
  if (original) {
    match = findUniqueExactMatch(original, pages, pdf);
    const isNumericField =
      NUMERIC_FIELDS.has(field) ||
      field.endsWith(".line_total") ||
      field.endsWith(".unit_price");
    if (!match && isNumericField && Number.isFinite(Number(original))) {
      match = findUniqueNormalizedNumberMatch(Number(original), pages, pdf);
    }
  }
  return {
    field,
    original,
    reviewed: original ?? "",
    page: match ? match.page : null,
    offset: match ? match.offset : null,
    excerpt: match ? match.excerpt : null,
    confidence: match ? match.confidence : "unavailable",
    source: match ? "extracted" : "unavailable",
  };
}

/**
 * Only local document text can supply an excerpt.
 * Requires a unique exact or normalized span match — never invents pages or offsets.
 */
export function locateFields(
  data: ExtractedInvoiceData,
  pages: string[],
  pdf: boolean
): FieldEvidence[] {
  const out: FieldEvidence[] = [];
  for (const [field, value] of Object.entries(data)) {
    if (typeof value === "boolean") continue;
    if (field === "line_items") {
      if (Array.isArray(value)) {
        value.forEach((item, idx) => {
          if (!item || typeof item !== "object") return;
          if (typeof item.description === "string" && item.description.trim()) {
            out.push(
              locateSingleValue(
                `line_items[${idx}].description`,
                item.description,
                pages,
                pdf
              )
            );
          }
          if (item.line_total != null) {
            out.push(
              locateSingleValue(
                `line_items[${idx}].line_total`,
                item.line_total,
                pages,
                pdf
              )
            );
          }
        });
      }
      continue;
    }
    out.push(locateSingleValue(field, value, pages, pdf));
  }
  return out;
}

const VALID_CONFIDENCE = new Set(["exact", "normalized", "unavailable"]);
const VALID_SOURCE = new Set(["extracted", "reviewed", "unavailable"]);

export function validateEvidencePayload(raw: unknown): FieldEvidence[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
    .map((v): FieldEvidence | null => {
      if (typeof v.field !== "string" || !v.field.trim() || v.field.length > 120) {
        return null;
      }
      if (typeof v.reviewed !== "string" || v.reviewed.length > 2000) return null;
      const original =
        v.original === null || typeof v.original === "string" ? v.original : null;
      const excerpt =
        v.excerpt === null || (typeof v.excerpt === "string" && v.excerpt.length <= 500)
          ? v.excerpt
          : null;
      const page =
        v.page === null || (Number.isInteger(v.page) && (v.page as number) >= 1)
          ? (v.page as number | null)
          : null;
      const offset =
        v.offset === null || (Number.isInteger(v.offset) && (v.offset as number) >= 0)
          ? (v.offset as number | null)
          : null;
      // Never accept a positive location/confidence claim without a backing excerpt
      const hasLocation = Boolean(excerpt && offset !== null);
      const rawConf = typeof v.confidence === "string" ? v.confidence : undefined;
      const confidence =
        hasLocation && rawConf && VALID_CONFIDENCE.has(rawConf)
          ? (rawConf as FieldEvidence["confidence"])
          : hasLocation
            ? "exact"
            : "unavailable";
      const rawSrc = typeof v.source === "string" ? v.source : undefined;
      const source =
        rawSrc && VALID_SOURCE.has(rawSrc)
          ? (rawSrc as FieldEvidence["source"])
          : original !== v.reviewed
            ? "reviewed"
            : hasLocation
              ? "extracted"
              : "unavailable";
      return {
        field: v.field.trim(),
        original,
        reviewed: v.reviewed,
        excerpt: hasLocation ? excerpt : null,
        page: hasLocation ? page : null,
        offset: hasLocation ? offset : null,
        confidence,
        source,
      };
    })
    .filter((v): v is FieldEvidence => v !== null);
}

export function readFieldEvidence(notes: string | null): FieldEvidence[] | null {
  try {
    const data = JSON.parse(notes ?? "");
    if (
      (data.version !== "intake-v1" && data.version !== "intake-v2") ||
      !Array.isArray(data.fields)
    ) {
      return null;
    }
    return validateEvidencePayload(data.fields);
  } catch {
    return null;
  }
}
