import type {
  AiBudgetCheckResult,
  AiCredentialSlotConfig,
  AiErrorCategory,
  AiProviderFailure,
  AiProviderSuccess,
  AiSlotHealthSnapshot,
  AiSlotId,
} from "./types.ts";

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
  maxMs = 3_600_000
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxMs, Math.round(secs * 1000));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - nowMs));
  }
  return null;
}

/**
 * Parses Groq-style reset durations such as "2m59.56s", "7.66s", "1h2m", "500ms".
 */
export function parseDurationToMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const regex = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    matched = true;
    const val = Number(match[1]);
    const unit = match[2];
    if (unit === "ms") total += val;
    else if (unit === "s") total += val * 1000;
    else if (unit === "m") total += val * 60_000;
    else if (unit === "h") total += val * 3_600_000;
  }
  return matched ? Math.round(total) : null;
}

interface InternalSlotState extends AiSlotHealthSnapshot {
  quotaScopeKey: string;
  halfOpenInFlight: boolean;
  openCount: number;
}

export interface AiHealthTrackerOptions {
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  degradedFailureThreshold: number;
  jitterFn?: () => number;
}

export class AiHealthTracker {
  private readonly slots = new Map<AiSlotId, InternalSlotState>();
  private readonly scopeCooldownUntil = new Map<string, number>();
  private readonly cooldownBaseMs: number;
  private readonly cooldownMaxMs: number;
  private readonly degradedFailureThreshold: number;
  private readonly jitterFn: () => number;

  constructor(slots: AiCredentialSlotConfig[], options: AiHealthTrackerOptions) {
    this.cooldownBaseMs = Math.max(100, options.cooldownBaseMs);
    this.cooldownMaxMs = Math.max(this.cooldownBaseMs, options.cooldownMaxMs);
    this.degradedFailureThreshold = Math.max(1, options.degradedFailureThreshold);
    this.jitterFn = options.jitterFn ?? (() => Math.random());

    for (const s of slots) {
      this.slots.set(s.slotId, {
        slotId: s.slotId,
        provider: s.provider,
        model: s.model,
        quotaScopeKey: s.quotaScopeKey,
        state: s.enabled ? "HEALTHY" : "DISABLED",
        consecutiveFailures: 0,
        cooldownUntilMs: null,
        disabledReason: s.enabled ? null : (s.disabledReason ?? "not_configured"),
        lastErrorCategory: null,
        lastStatusCode: null,
        lastLatencyMs: null,
        lastSuccessAtMs: null,
        lastFailureAtMs: null,
        totalRequests: 0,
        totalSuccesses: 0,
        totalFailures: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        halfOpenInFlight: false,
        openCount: 0,
      });
    }
  }

  /**
   * Attempts to acquire permission to call `slotId`.
   * - Respects `DISABLED` slots (auth invalid, forbidden policy, not configured).
   * - Respects shared `quotaScopeKey` cooldown so keys sharing an account quota do
   *   NOT bypass rate limits by rotating.
   * - Transitions `OPEN -> HALF_OPEN` once cooldown elapses and permits EXACTLY ONE
   *   single-flight recovery probe.
   */
  tryAcquire(
    slotId: AiSlotId,
    nowMs: number
  ): { allowed: true; isProbe: boolean } | { allowed: false; reason: string } {
    const slot = this.slots.get(slotId);
    if (!slot) return { allowed: false, reason: "unknown_slot" };

    if (slot.state === "DISABLED") {
      return {
        allowed: false,
        reason: slot.disabledReason ?? "slot_disabled",
      };
    }

    const scopeUntil = this.scopeCooldownUntil.get(slot.quotaScopeKey) ?? 0;
    if (scopeUntil > nowMs) {
      return { allowed: false, reason: "shared_quota_cooldown" };
    }

    if (slot.state === "OPEN") {
      if (slot.cooldownUntilMs !== null && slot.cooldownUntilMs > nowMs) {
        return { allowed: false, reason: "cooldown_open" };
      }
      slot.state = "HALF_OPEN";
      slot.halfOpenInFlight = true;
      slot.totalRequests += 1;
      return { allowed: true, isProbe: true };
    }

    if (slot.state === "HALF_OPEN") {
      if (slot.halfOpenInFlight) {
        return { allowed: false, reason: "recovery_probe_in_flight" };
      }
      slot.halfOpenInFlight = true;
      slot.totalRequests += 1;
      return { allowed: true, isProbe: true };
    }

    slot.totalRequests += 1;
    return { allowed: true, isProbe: false };
  }

  recordSuccess(result: AiProviderSuccess, nowMs: number): void {
    const slot = this.slots.get(result.slotId);
    if (!slot) return;

    slot.state = "HEALTHY";
    slot.halfOpenInFlight = false;
    slot.consecutiveFailures = 0;
    slot.openCount = 0;
    slot.cooldownUntilMs = null;
    slot.lastLatencyMs = result.latencyMs;
    slot.lastSuccessAtMs = nowMs;
    slot.lastErrorCategory = null;
    slot.lastStatusCode = 200;
    slot.totalSuccesses += 1;
    slot.promptTokens += result.usage.promptTokens ?? 0;
    slot.completionTokens += result.usage.completionTokens ?? 0;
    slot.totalTokens += result.usage.totalTokens ?? 0;
  }

  recordFailure(
    failure: AiProviderFailure,
    nowMs: number,
    options: { isProbe?: boolean; countsTowardCircuit?: boolean } = {}
  ): void {
    const slot = this.slots.get(failure.slotId);
    if (!slot) return;

    slot.halfOpenInFlight = false;
    slot.lastLatencyMs = failure.latencyMs;
    slot.lastFailureAtMs = nowMs;
    slot.lastErrorCategory = failure.category;
    slot.lastStatusCode = failure.statusCode;
    slot.totalFailures += 1;

    if (failure.disableSlot) {
      slot.state = "DISABLED";
      slot.disabledReason = failure.category;
      slot.cooldownUntilMs = null;
      return;
    }

    if (options.countsTowardCircuit === false) {
      // e.g. output validation rejection: do not punish upstream health permanently,
      // just release half-open lock back to previous healthy/degraded state.
      if (slot.state === "HALF_OPEN") {
        slot.state = "DEGRADED";
      }
      return;
    }

    slot.consecutiveFailures += 1;

    const immediateOpen =
      failure.category === "rate_limit" ||
      failure.category === "quota_exhausted" ||
      options.isProbe === true ||
      slot.consecutiveFailures >= this.degradedFailureThreshold;

    if (immediateOpen) {
      slot.openCount += 1;
      const expFactor = Math.pow(2, Math.min(slot.openCount - 1, 5));
      const baseBackoff = Math.min(this.cooldownMaxMs, this.cooldownBaseMs * expFactor);
      const jitterRatio = Math.max(0, Math.min(1, this.jitterFn()));
      const jitteredMs = Math.round(baseBackoff * (0.85 + jitterRatio * 0.3));
      const requestedWait =
        typeof failure.retryAfterMs === "number" && failure.retryAfterMs > 0
          ? failure.retryAfterMs
          : typeof failure.rateLimit?.resetRequestsMs === "number" &&
              failure.rateLimit.resetRequestsMs > 0 &&
              failure.category === "rate_limit"
            ? failure.rateLimit.resetRequestsMs
            : 0;
      const cooldownMs = Math.min(
        this.cooldownMaxMs,
        Math.max(jitteredMs, requestedWait)
      );
      slot.state = "OPEN";
      slot.cooldownUntilMs = nowMs + cooldownMs;

      if (failure.category === "rate_limit" || failure.category === "quota_exhausted") {
        const existingScopeUntil = this.scopeCooldownUntil.get(slot.quotaScopeKey) ?? 0;
        this.scopeCooldownUntil.set(
          slot.quotaScopeKey,
          Math.max(existingScopeUntil, slot.cooldownUntilMs)
        );
      }
    } else {
      slot.state = "DEGRADED";
    }
  }

  releaseProbeIfUnused(slotId: AiSlotId): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    if (slot.halfOpenInFlight) {
      slot.halfOpenInFlight = false;
      if (slot.state === "HALF_OPEN") {
        slot.state = "OPEN";
      }
    }
  }

  getSnapshot(slotId: AiSlotId): AiSlotHealthSnapshot | null {
    const s = this.slots.get(slotId);
    if (!s) return null;
    return {
      slotId: s.slotId,
      provider: s.provider,
      model: s.model,
      state: s.state,
      consecutiveFailures: s.consecutiveFailures,
      cooldownUntilMs: s.cooldownUntilMs,
      disabledReason: s.disabledReason,
      lastErrorCategory: s.lastErrorCategory,
      lastStatusCode: s.lastStatusCode,
      lastLatencyMs: s.lastLatencyMs,
      lastSuccessAtMs: s.lastSuccessAtMs,
      lastFailureAtMs: s.lastFailureAtMs,
      totalRequests: s.totalRequests,
      totalSuccesses: s.totalSuccesses,
      totalFailures: s.totalFailures,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.totalTokens,
    };
  }

  getAllSnapshots(): AiSlotHealthSnapshot[] {
    return Array.from(this.slots.keys())
      .map((id) => this.getSnapshot(id))
      .filter((s): s is AiSlotHealthSnapshot => s !== null);
  }
}

interface BudgetWindow {
  timestamps: number[];
}

/**
 * In-memory per-session and global inference budget guard.
 * Note: On serverless multi-instance deployments (e.g. Vercel Functions), each
 * warm instance enforces this independently; production high-scale deployments
 * should pair this with a durable store (Redis/Postgres) via the router's
 * optional `consumeExternalBudget` callback.
 */
export class AiBudgetTracker {
  private readonly sessionWindows = new Map<string, BudgetWindow>();
  private readonly globalWindow: BudgetWindow = { timestamps: [] };
  private readonly sessionLimit: number;
  private readonly sessionWindowMs: number;
  private readonly globalLimit: number;
  private readonly globalWindowMs: number;

  constructor(options: {
    sessionLimit: number;
    sessionWindowMs: number;
    globalLimit: number;
    globalWindowMs: number;
  }) {
    this.sessionLimit = Math.max(1, options.sessionLimit);
    this.sessionWindowMs = Math.max(1_000, options.sessionWindowMs);
    this.globalLimit = Math.max(1, options.globalLimit);
    this.globalWindowMs = Math.max(1_000, options.globalWindowMs);
  }

  private prune(win: BudgetWindow, windowMs: number, nowMs: number): void {
    const cutoff = nowMs - windowMs;
    if (win.timestamps.length === 0) return;
    let firstValid = 0;
    while (firstValid < win.timestamps.length && win.timestamps[firstValid] <= cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      win.timestamps.splice(0, firstValid);
    }
  }

  checkAndConsume(sessionKey: string, nowMs: number): AiBudgetCheckResult {
    this.prune(this.globalWindow, this.globalWindowMs, nowMs);
    let sess = this.sessionWindows.get(sessionKey);
    if (!sess) {
      // Bound map growth in long-lived server processes
      if (this.sessionWindows.size > 5_000) {
        const oldestKey = this.sessionWindows.keys().next().value;
        if (oldestKey) this.sessionWindows.delete(oldestKey);
      }
      sess = { timestamps: [] };
      this.sessionWindows.set(sessionKey, sess);
    }
    this.prune(sess, this.sessionWindowMs, nowMs);

    if (this.globalWindow.timestamps.length >= this.globalLimit) {
      return {
        allowed: false,
        scope: "global",
        remainingSession: Math.max(0, this.sessionLimit - sess.timestamps.length),
        remainingGlobal: 0,
      };
    }

    if (sess.timestamps.length >= this.sessionLimit) {
      return {
        allowed: false,
        scope: "session",
        remainingSession: 0,
        remainingGlobal: Math.max(
          0,
          this.globalLimit - this.globalWindow.timestamps.length
        ),
      };
    }

    sess.timestamps.push(nowMs);
    this.globalWindow.timestamps.push(nowMs);
    return {
      allowed: true,
      remainingSession: Math.max(0, this.sessionLimit - sess.timestamps.length),
      remainingGlobal: Math.max(
        0,
        this.globalLimit - this.globalWindow.timestamps.length
      ),
    };
  }
}

export function classifyHttpStatus(
  status: number,
  bodySnippet = ""
): { category: AiErrorCategory; retryable: boolean; disableSlot: boolean } {
  const lower = bodySnippet.toLowerCase();
  if (status === 401) {
    return { category: "auth_invalid", retryable: false, disableSlot: true };
  }
  if (status === 403) {
    return { category: "forbidden_policy", retryable: false, disableSlot: true };
  }
  if (status === 429) {
    const isQuota =
      /\b(quota|daily|per\s*day|billing|exceeded\s+your\s+current\s+quota|resource_exhausted)\b/.test(
        lower
      );
    return {
      category: isQuota ? "quota_exhausted" : "rate_limit",
      retryable: true,
      disableSlot: false,
    };
  }
  if (status === 408 || status === 504) {
    return { category: "timeout", retryable: true, disableSlot: false };
  }
  if (status >= 500) {
    return { category: "transient_5xx", retryable: true, disableSlot: false };
  }
  if (status === 400 || status === 404 || status === 422) {
    return { category: "bad_request", retryable: false, disableSlot: false };
  }
  return { category: "network", retryable: true, disableSlot: false };
}
