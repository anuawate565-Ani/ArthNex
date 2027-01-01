import { createHmac } from "node:crypto";
import type { AiBudgetCheckResult } from "./types.ts";

export interface DurableBudgetRpcRow {
  allowed: boolean;
  denied_scope: string | null;
  remaining_session: number;
  remaining_global: number;
  lease_id: string | null;
  retry_after_seconds: number;
}

export interface DurableAiBudgetConfig {
  globalScopeName: string;
  sessionLimit: number;
  sessionWindowMs: number;
  globalLimit: number;
  globalWindowMs: number;
  maxSessionConcurrency: number;
  maxGlobalConcurrency: number;
  leaseTtlSeconds: number;
}

export interface DurableAiBudgetClient {
  consume(sessionKey: string): Promise<AiBudgetCheckResult & { leaseId?: string | null }>;
  release(leaseId: string | null | undefined): Promise<void>;
}

function hashBucket(prefix: string, rawKey: string, hmacSecret: string): string {
  const digest = createHmac("sha256", hmacSecret)
    .update(`${prefix}:${rawKey}`, "utf8")
    .digest("hex");
  return `${prefix}:${digest.slice(0, 48)}`;
}

/**
 * Durable PostgreSQL-backed atomic AI inference budget & concurrency guard (V4.1).
 *
 * Security invariants:
 * - Keys are HMAC-SHA256 hashed using `RATE_LIMIT_HASH_SECRET` (>= 16 chars) so raw
 *   user/company IDs never sit in `ai_usage_budgets`.
 * - Fails CLOSED (`allowed: false`) when secret is missing or database RPC errors.
 * - Strictly serialized across ALL serverless instances via `pg_advisory_xact_lock`.
 */
export function createDurableAiBudgetClient(params: {
  config: DurableAiBudgetConfig;
  hmacSecret?: string;
  consumeRpc: (args: {
    p_session_key: string;
    p_session_limit: number;
    p_session_window_ms: number;
    p_global_key: string;
    p_global_limit: number;
    p_global_window_ms: number;
    p_max_session_concurrency: number;
    p_max_global_concurrency: number;
    p_lease_ttl_seconds: number;
  }) => Promise<{ data: DurableBudgetRpcRow[] | null; error: unknown }>;
  releaseRpc: (args: { p_lease_id: string }) => Promise<{ error: unknown }>;
}): DurableAiBudgetClient {
  return {
    async consume(sessionKey: string) {
      const secret =
        params.hmacSecret?.trim() || process.env.RATE_LIMIT_HASH_SECRET?.trim() || "";
      if (secret.length < 16) {
        return {
          allowed: false,
          scope: "global",
          remainingSession: 0,
          remainingGlobal: 0,
          leaseId: null,
        };
      }

      const sessionBucket = hashBucket("ais", sessionKey, secret);
      const globalBucket = hashBucket("aig", params.config.globalScopeName, secret);

      try {
        const { data, error } = await params.consumeRpc({
          p_session_key: sessionBucket,
          p_session_limit: params.config.sessionLimit,
          p_session_window_ms: params.config.sessionWindowMs,
          p_global_key: globalBucket,
          p_global_limit: params.config.globalLimit,
          p_global_window_ms: params.config.globalWindowMs,
          p_max_session_concurrency: params.config.maxSessionConcurrency,
          p_max_global_concurrency: params.config.maxGlobalConcurrency,
          p_lease_ttl_seconds: params.config.leaseTtlSeconds,
        });
        if (error || !Array.isArray(data) || data.length === 0) {
          return {
            allowed: false,
            scope: "global",
            remainingSession: 0,
            remainingGlobal: 0,
            leaseId: null,
          };
        }
        const row = data[0];
        const scope =
          row.denied_scope === "session" || row.denied_scope === "session_concurrency"
            ? "session"
            : row.denied_scope === "global" || row.denied_scope === "global_concurrency"
              ? "global"
              : undefined;
        return {
          allowed: row.allowed === true,
          scope,
          remainingSession: Math.max(0, Number(row.remaining_session ?? 0)),
          remainingGlobal: Math.max(0, Number(row.remaining_global ?? 0)),
          leaseId: row.lease_id ?? null,
        };
      } catch {
        return {
          allowed: false,
          scope: "global",
          remainingSession: 0,
          remainingGlobal: 0,
          leaseId: null,
        };
      }
    },

    async release(leaseId) {
      if (!leaseId) return;
      try {
        await params.releaseRpc({ p_lease_id: leaseId });
      } catch {
        // Leases auto-expire cleanly via TTL even if serverless teardown fails
      }
    },
  };
}
