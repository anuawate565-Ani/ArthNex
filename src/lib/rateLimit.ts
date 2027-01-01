/**
 * Lightweight in-memory sliding-window rate limiter & input sanitizer
 * for Next.js Route Handlers.
 */

const buckets = new Map<string, number[]>();

/**
 * Shared rate-limit result contract.
 * NOTE: `checkRateLimit()` below is an IN-MEMORY development/test fallback ONLY.
 * Serverless deployments MUST pass the PostgreSQL-backed distributed limiter
 * (`check_distributed_rate_limit` RPC from migration 012).
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  unavailable?: boolean;
}

export type AsyncRateLimiter = (params: {
  key: string;
  maxRequests: number;
  windowMs: number;
  nowMs?: number;
}) => Promise<RateLimitResult>;

const VALID_IP_REGEX = /^[0-9a-fA-F:.]{2,45}$/;

function sanitizeIpCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim();
  if (!first || first.length > 45) return null;
  return VALID_IP_REGEX.test(first) ? first : null;
}

/**
 * Extracts client IP trusting ONLY platform-verified headers in production (B3).
 * - On Vercel / production, `x-vercel-forwarded-for` is overwritten at the edge
 *   and cannot be spoofed by clients. Alternate headers (`cf-connecting-ip`,
 *   `x-real-ip`) are trusted ONLY when explicitly opted in via
 *   `TRUSTED_PROXY_HEADER`. Arbitrary client-supplied `x-forwarded-for` is
 *   NEVER trusted in production.
 * - When no trustworthy header is present in production, returns a shared
 *   conservative bucket key `"unknown_untrusted"` so rate limiting still applies
 *   and is never bypassed.
 */
export function getClientIp(req: Request): string {
  const isProd = process.env.NODE_ENV === "production";
  const trustedHeader = process.env.TRUSTED_PROXY_HEADER?.trim().toLowerCase();

  const vercelIp = sanitizeIpCandidate(req.headers.get("x-vercel-forwarded-for"));
  if (vercelIp) return vercelIp;

  if (trustedHeader === "cf-connecting-ip") {
    const cfIp = sanitizeIpCandidate(req.headers.get("cf-connecting-ip"));
    if (cfIp) return cfIp;
  } else if (trustedHeader === "x-real-ip") {
    const realIp = sanitizeIpCandidate(req.headers.get("x-real-ip"));
    if (realIp) return realIp;
  }

  if (isProd) {
    return "unknown_untrusted";
  }

  // Non-production local dev / test convenience fallback only
  const cfIp = sanitizeIpCandidate(req.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;
  const realIp = sanitizeIpCandidate(req.headers.get("x-real-ip"));
  if (realIp) return realIp;
  const devFwd = sanitizeIpCandidate(req.headers.get("x-forwarded-for"));
  if (devFwd) return devFwd;
  return "local";
}

export function checkRateLimit(params: {
  key: string;
  maxRequests: number;
  windowMs: number;
  nowMs?: number;
}): RateLimitResult {
  const now = params.nowMs ?? Date.now();
  const cutoff = now - params.windowMs;
  const existing = buckets.get(params.key) ?? [];
  const active = existing.filter((ts) => ts > cutoff);

  if (active.length >= params.maxRequests) {
    const oldest = active[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + params.windowMs - now) / 1000)
    );
    buckets.set(params.key, active);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  active.push(now);
  buckets.set(params.key, active);

  // Bound memory strictly across both expired buckets and active burst keys
  if (buckets.size > 1000) {
    for (const [k, timestamps] of buckets.entries()) {
      if (timestamps.every((t) => t <= cutoff)) {
        buckets.delete(k);
      }
    }
    while (buckets.size > 1000) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, params.maxRequests - active.length),
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitStore(): void {
  buckets.clear();
}

export function stripControlChars(input: string): string {
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export function isSameOriginRequest(req: Request): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true; // Non-browser clients / Cron / server-side curl
  const host = req.headers.get("host");
  if (!host) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
}
