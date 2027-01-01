import { deriveAccountType } from "../authConfig.ts";
import { createHash, timingSafeEqual } from "node:crypto";

export interface VerifiedUser {
  id: string;
  isAnonymous?: boolean;
  accountType?: "anonymous" | "registered" | "unknown";
  emailConfirmed?: boolean;
  email?: string;
}

export interface AuthVerifier {
  getUser(token: string): Promise<{ user: VerifiedUser | null; error: boolean }>;
}

const BEARER_HEADER_REGEX = /^Bearer (\S+)$/;
const CANONICAL_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID_REGEX.test(value.trim());
}

/**
 * Strictly extracts a Bearer token from an Authorization header.
 * Returns null if missing, empty, or malformed.
 */
export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = BEARER_HEADER_REGEX.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  if (!token) return null;
  return token;
}

/**
 * Constant-time secret comparison using SHA-256 digests so inputs of
 * equal or differing lengths are compared safely without leaking length or prefix.
 */
export function timingSafeSecretEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Streaming JSON body reader with strict Content-Type enforcement and
 * incremental byte-cap cancellation (M-5, Low #8).
 * Never buffers an unbounded request body via `req.text()` when
 * Content-Length is missing or spoofed.
 */
export async function parseJsonBodyWithLimit(
  req: Request,
  maxBytes: number,
  options?: { requireContentType?: boolean }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      status: 400 | 413;
      reason: "content_type" | "too_large" | "invalid_json";
    }
> {
  const contentType = req.headers.get("content-type");
  const requireContentType = options?.requireContentType ?? false;
  if (
    (requireContentType && !contentType) ||
    (contentType && !/^\s*application\/json(?:\s*;|$)/i.test(contentType))
  ) {
    return { ok: false, status: 400, reason: "content_type" };
  }

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, reason: "too_large" };
    }
  }

  let rawText = "";
  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, reason: "too_large" };
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 400, reason: "invalid_json" };
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder("utf-8").decode(merged);
  } else {
    try {
      rawText = await req.text();
    } catch {
      return { ok: false, status: 400, reason: "invalid_json" };
    }
    if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
      return { ok: false, status: 413, reason: "too_large" };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, reason: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: "invalid_json" };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

/**
 * Verifies a Supabase access token via the server-side Auth API.
 * Never decodes or trusts JWT claims locally.
 * Fail-closed checks (Priority C / AUD-H-02 / P2-01):
 * - `accountType`: `"registered"` ONLY on explicit boolean `isAnonymous === false`,
 *   `"anonymous"` ONLY on explicit boolean `isAnonymous === true`, otherwise `"unknown"`.
 * - `isAnonymous`: `accountType !== "registered"` (unknown stays blocked for privileged actions).
 * - `emailConfirmed`: requires explicit `emailConfirmed === true` for registered users.
 */
export async function verifySupabaseUserToken(
  verifier: AuthVerifier,
  token: string
): Promise<VerifiedUser | null> {
  if (!token) return null;
  try {
    const result = await verifier.getUser(token);
    if (result.error || !result.user?.id) {
      return null;
    }
    const accountType = deriveAccountType(
      result.user.isAnonymous,
      result.user.accountType
    );
    return {
      id: result.user.id,
      isAnonymous: accountType !== "registered",
      ...(accountType === "unknown" ? { accountType: "unknown" as const } : {}),
      emailConfirmed: result.user.emailConfirmed === true,
      ...(typeof result.user.email === "string" && result.user.email
        ? { email: result.user.email }
        : {}),
    };
  } catch {
    return null;
  }
}
