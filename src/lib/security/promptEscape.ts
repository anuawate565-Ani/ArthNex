import { stripControlChars } from "../rateLimit.ts";

// Strips zero-width and bidirectional override control characters that can be
// used to visually split or disguise closing delimiter tags inside untrusted text.
const ZERO_WIDTH_AND_BIDI_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const SAFE_TAG_NAME_REGEX = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * Escapes untrusted document or user text for safe embedding inside XML-style
 * LLM prompt boundary tags (M-03).
 *
 * Guarantees:
 * - Ampersands are escaped FIRST before introducing any XML entities.
 * - No literal `<`, `>`, `"`, or `'` can break out of the enclosing delimiter.
 * - Zero-width/bidi override controls are removed to block visual tag spoofing.
 * - Normal Unicode (e.g., ₹, Indic scripts, accented Latin) is preserved.
 */
export function escapeXmlUntrustedText(
  raw: string | null | undefined,
  maxLen?: number
): string {
  if (!raw) return "";
  let cleaned = stripControlChars(raw).replace(ZERO_WIDTH_AND_BIDI_REGEX, "");
  if (typeof maxLen === "number" && maxLen > 0 && cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen);
  }
  return cleaned
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Safely wraps untrusted content in an XML-style delimiter tag after escaping.
 * Throws if `tagName` is not a strict lowercase identifier.
 */
export function wrapUntrustedBlock(
  tagName: string,
  raw: string | null | undefined,
  maxLen?: number
): string {
  if (!SAFE_TAG_NAME_REGEX.test(tagName)) {
    throw new Error("Invalid prompt delimiter tag name.");
  }
  const escaped = escapeXmlUntrustedText(raw, maxLen);
  return `<${tagName}>\n${escaped}\n</${tagName}>`;
}

/**
 * Escapes `<`, `>`, and `&` inside a JSON-serialized string using standard
 * JSON unicode escapes so the payload remains valid JSON AND cannot emit a
 * literal closing XML tag such as `</verified_facts_json>`.
 */
export function safeJsonForXmlBlock(value: unknown): string {
  return JSON.stringify(value)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}
