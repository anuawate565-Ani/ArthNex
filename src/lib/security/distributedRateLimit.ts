import { createHash, createHmac } from "node:crypto";
import type { AsyncRateLimiter, RateLimitResult } from "../rateLimit.ts";
import { checkRateLimit } from "../rateLimit.ts";

export interface DistributedRateLimitRpcRow {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
}

export type RateLimitRpcExecutor = (params: {
  p_bucket_key: string;
  p_max_requests: number;
  p_window_ms: number;
}) => Promise<{ data: DistributedRateLimitRpcRow[] | null; error: unknown }>;

function resolveHmacSecret(hmacSecret?: string): string | null {
  const secret = hmacSecret?.trim() || process.env.RATE_LIMIT_HASH_SECRET?.trim() || "";
  return secret.length >= 16 ? secret : null;
}

function hashKey(rawKey: string, hmacSecret: string | null): string {
  const idx = rawKey.indexOf(":");
  const prefix = idx > 0 ? rawKey.slice(0, Math.min(20, idx)) : "rl";
  const digest = hmacSecret
    ? createHmac("sha256", hmacSecret).update(rawKey, "utf8").digest("hex")
    : createHash("sha256").update(rawKey, "utf8").digest("hex");
  return `${prefix}:${digest.slice(0, 48)}`;
}

/**
 * Shared PostgreSQL-backed atomic rate limiter (H-4 / B2 / B3 / AUD-L-09).
 * - Requires `RATE_LIMIT_HASH_SECRET` (>= 16 chars) in production and fails
 *   CLOSED with `unavailable: true` (HTTP 503 + Retry-After) when missing so
 *   bucket keys cannot be inverted via unkeyed rainbow tables.
 * - Falls back to SHA-256 strictly outside production when unconfigured.
 * - Fails CLOSED with `unavailable: true` when the database limiter errors or
 *   returns invalid data.
 */
export function createDistributedRateLimiter(params: {
  executeRpc: RateLimitRpcExecutor;
  allowDevFallback?: boolean;
  hmacSecret?: string;
  requireSecret?: boolean;
}): AsyncRateLimiter {
  const allowDevFallback = params.allowDevFallback === true;
  const requireSecret = params.requireSecret ?? process.env.NODE_ENV === "production";

  return async ({ key, maxRequests, windowMs, nowMs }): Promise<RateLimitResult> => {
    const hmacSecret = resolveHmacSecret(params.hmacSecret);
    if (requireSecret && !hmacSecret) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 30,
        unavailable: true,
      };
    }
    const bucketKey = hashKey(key, hmacSecret);
    try {
      const { data, error } = await params.executeRpc({
        p_bucket_key: bucketKey,
        p_max_requests: maxRequests,
        p_window_ms: windowMs,
      });
      if (error || !Array.isArray(data) || data.length === 0) {
        if (allowDevFallback) {
          return checkRateLimit({ key, maxRequests, windowMs, nowMs });
        }
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: 30,
          unavailable: true,
        };
      }
      const row = data[0];
      return {
        allowed: row.allowed === true,
        remaining: Math.max(0, Number(row.remaining ?? 0)),
        retryAfterSeconds: Math.max(0, Number(row.retry_after_seconds ?? 0)),
      };
    } catch {
      if (allowDevFallback) {
        return checkRateLimit({ key, maxRequests, windowMs, nowMs });
      }
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 30,
        unavailable: true,
      };
    }
  };
}
