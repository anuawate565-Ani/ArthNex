import { createGeminiAdapter } from "./adapters/gemini.ts";
import { createGroqAdapter } from "./adapters/groq.ts";
import { loadAiRouterConfig } from "./config.ts";
import { AiBudgetTracker, AiHealthTracker } from "./health.ts";
import type {
  AiAttemptTelemetry,
  AiBudgetCheckResult,
  AiConversationMessage,
  AiProviderAdapter,
  AiRouterConfig,
  AiRoutingOutcome,
  AiSlotHealthSnapshot,
  AiSlotId,
} from "./types.ts";

export interface AiRouteRequest {
  sessionKey: string;
  systemPrompt: string;
  userPrompt: string;
  history: AiConversationMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  validateResponse?: (text: string) => { ok: true } | { ok: false; reason: string };
}

export interface AiRouterDeps {
  config: AiRouterConfig;
  adapters?: AiProviderAdapter[];
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  jitterFn?: () => number;
  consumeExternalBudget?: (sessionKey: string) => Promise<AiBudgetCheckResult>;
  releaseExternalLease?: (leaseId: string | null | undefined) => Promise<void>;
}

export class AiProviderRouter {
  readonly config: AiRouterConfig;
  private readonly adaptersBySlot = new Map<AiSlotId, AiProviderAdapter>();
  private readonly health: AiHealthTracker;
  private readonly budget: AiBudgetTracker;
  private readonly nowMs: () => number;
  private readonly consumeExternalBudget?: (
    sessionKey: string
  ) => Promise<AiBudgetCheckResult>;
  private readonly releaseExternalLease?: (
    leaseId: string | null | undefined
  ) => Promise<void>;

  constructor(deps: AiRouterDeps) {
    this.config = deps.config;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.consumeExternalBudget = deps.consumeExternalBudget;
    this.releaseExternalLease = deps.releaseExternalLease;

    const adapters =
      deps.adapters ??
      deps.config.slots.map((slot) =>
        slot.provider === "groq"
          ? createGroqAdapter(slot, { fetchImpl: deps.fetchImpl, nowMs: this.nowMs })
          : createGeminiAdapter(slot, { fetchImpl: deps.fetchImpl, nowMs: this.nowMs })
      );

    for (const adapter of adapters) {
      this.adaptersBySlot.set(adapter.slotId, adapter);
    }

    this.health = new AiHealthTracker(deps.config.slots, {
      cooldownBaseMs: deps.config.cooldownBaseMs,
      cooldownMaxMs: deps.config.cooldownMaxMs,
      degradedFailureThreshold: deps.config.degradedFailureThreshold,
      jitterFn: deps.jitterFn,
    });

    this.budget = new AiBudgetTracker({
      sessionLimit: deps.config.sessionBudgetLimit,
      sessionWindowMs: deps.config.sessionBudgetWindowMs,
      globalLimit: deps.config.globalBudgetLimit,
      globalWindowMs: deps.config.globalBudgetWindowMs,
    });
  }

  hasAnyEligibleSlot(): boolean {
    return this.config.slots.some((s) => s.enabled);
  }

  getHealthSnapshots(): AiSlotHealthSnapshot[] {
    return this.health.getAllSnapshots();
  }

  async route(req: AiRouteRequest): Promise<AiRoutingOutcome> {
    const startMs = this.nowMs();
    const attempts: AiAttemptTelemetry[] = [];

    const totalInputChars =
      req.systemPrompt.length +
      req.userPrompt.length +
      req.history.reduce((sum, m) => sum + m.content.length, 0);

    if (totalInputChars > this.config.maxInputChars) {
      return {
        ok: false,
        reason: "input_too_large",
        latencyMs: Math.max(0, this.nowMs() - startMs),
        attempts,
        budget: { allowed: true },
      };
    }

    if (!this.hasAnyEligibleSlot()) {
      return {
        ok: false,
        reason: "no_eligible_providers",
        latencyMs: Math.max(0, this.nowMs() - startMs),
        attempts,
        budget: { allowed: true },
      };
    }

    const budgetCheck = this.consumeExternalBudget
      ? await this.consumeExternalBudget(req.sessionKey)
      : this.budget.checkAndConsume(req.sessionKey, startMs);

    if (!budgetCheck.allowed) {
      return {
        ok: false,
        reason: "budget_exceeded",
        budgetScope: budgetCheck.scope,
        latencyMs: Math.max(0, this.nowMs() - startMs),
        attempts,
        budget: budgetCheck,
      };
    }

    try {
      return await this.executeProviderSequence(req, startMs, attempts, budgetCheck);
    } finally {
      if (this.releaseExternalLease && budgetCheck.leaseId) {
        await this.releaseExternalLease(budgetCheck.leaseId);
      }
    }
  }

  private async executeProviderSequence(
    req: AiRouteRequest,
    startMs: number,
    attempts: AiAttemptTelemetry[],
    budgetCheck: AiBudgetCheckResult
  ): Promise<AiRoutingOutcome> {
    const deadlineAt = startMs + this.config.totalDeadlineMs;
    let callsExecuted = 0;
    let lastValidationReason: string | undefined;
    let hadFailureBeforeSuccess = false;
    let firstFailureReason: string | null = null;
    let eligibleCandidateSeen = false;

    for (const slotId of this.config.providerOrder) {
      const adapter = this.adaptersBySlot.get(slotId);
      if (!adapter) continue;

      if (!adapter.enabled) {
        attempts.push({
          provider: adapter.provider,
          slotId,
          model: adapter.model,
          ok: false,
          latencyMs: 0,
          skippedReason: adapter.disabledReason ?? "not_configured",
        });
        continue;
      }

      if (callsExecuted >= this.config.maxAttempts) {
        attempts.push({
          provider: adapter.provider,
          slotId,
          model: adapter.model,
          ok: false,
          latencyMs: 0,
          skippedReason: "max_attempts_reached",
        });
        continue;
      }

      const now = this.nowMs();
      const remainingDeadlineMs = deadlineAt - now;
      if (remainingDeadlineMs <= 0) {
        return {
          ok: false,
          reason: "deadline_exceeded",
          lastValidationReason,
          latencyMs: Math.max(0, now - startMs),
          attempts,
          budget: budgetCheck,
        };
      }

      const acquire = this.health.tryAcquire(slotId, now);
      if (!acquire.allowed) {
        attempts.push({
          provider: adapter.provider,
          slotId,
          model: adapter.model,
          ok: false,
          latencyMs: 0,
          skippedReason: acquire.reason,
        });
        hadFailureBeforeSuccess = true;
        if (!firstFailureReason) firstFailureReason = acquire.reason;
        continue;
      }

      eligibleCandidateSeen = true;
      callsExecuted += 1;
      const attemptTimeoutMs = Math.max(
        250,
        Math.min(this.config.requestTimeoutMs, remainingDeadlineMs)
      );

      let result;
      try {
        result = await adapter.generate({
          systemPrompt: req.systemPrompt,
          userPrompt: req.userPrompt,
          history: req.history,
          temperature: req.temperature ?? 0,
          maxOutputTokens: Math.min(
            this.config.maxOutputTokens,
            req.maxOutputTokens ?? this.config.maxOutputTokens
          ),
          timeoutMs: attemptTimeoutMs,
        });
      } catch {
        this.health.releaseProbeIfUnused(slotId);
        result = {
          ok: false as const,
          category: "network" as const,
          retryable: true,
          disableSlot: false,
          statusCode: null,
          retryAfterMs: null,
          provider: adapter.provider,
          slotId,
          model: adapter.model,
          latencyMs: Math.max(0, this.nowMs() - now),
          message: "adapter_threw",
        };
      }

      if (!result.ok) {
        this.health.recordFailure(result, this.nowMs(), {
          isProbe: acquire.isProbe,
          countsTowardCircuit: true,
        });
        attempts.push({
          provider: result.provider,
          slotId: result.slotId,
          model: result.model,
          ok: false,
          category: result.category,
          statusCode: result.statusCode,
          latencyMs: result.latencyMs,
        });
        hadFailureBeforeSuccess = true;
        if (!firstFailureReason) firstFailureReason = result.category;
        continue;
      }

      if (req.validateResponse) {
        const validation = req.validateResponse(result.text);
        if (!validation.ok) {
          lastValidationReason = validation.reason;
          this.health.recordFailure(
            {
              ok: false,
              category: "validation_failed",
              retryable: this.config.retryOnValidationFailure,
              disableSlot: false,
              statusCode: 200,
              retryAfterMs: null,
              provider: result.provider,
              slotId: result.slotId,
              model: result.model,
              latencyMs: result.latencyMs,
              message: validation.reason,
            },
            this.nowMs(),
            { isProbe: acquire.isProbe, countsTowardCircuit: false }
          );
          attempts.push({
            provider: result.provider,
            slotId: result.slotId,
            model: result.model,
            ok: false,
            category: "validation_failed",
            statusCode: 200,
            latencyMs: result.latencyMs,
          });
          hadFailureBeforeSuccess = true;
          if (!firstFailureReason) firstFailureReason = "validation_failed";
          if (!this.config.retryOnValidationFailure) {
            return {
              ok: false,
              reason: "validation_failed",
              lastValidationReason,
              latencyMs: Math.max(0, this.nowMs() - startMs),
              attempts,
              budget: budgetCheck,
            };
          }
          continue;
        }
      }

      this.health.recordSuccess(result, this.nowMs());
      attempts.push({
        provider: result.provider,
        slotId: result.slotId,
        model: result.model,
        ok: true,
        statusCode: 200,
        latencyMs: result.latencyMs,
      });

      return {
        ok: true,
        text: result.text,
        provider: result.provider,
        slotId: result.slotId,
        model: result.model,
        fallbackOccurred: hadFailureBeforeSuccess,
        fallbackReason: hadFailureBeforeSuccess ? firstFailureReason : null,
        latencyMs: Math.max(0, this.nowMs() - startMs),
        usage: result.usage,
        attempts,
        budget: budgetCheck,
      };
    }

    if (!eligibleCandidateSeen) {
      return {
        ok: false,
        reason: "no_eligible_providers",
        latencyMs: Math.max(0, this.nowMs() - startMs),
        attempts,
        budget: budgetCheck,
      };
    }

    return {
      ok: false,
      reason: lastValidationReason ? "validation_failed" : "all_providers_failed",
      lastValidationReason,
      latencyMs: Math.max(0, this.nowMs() - startMs),
      attempts,
      budget: budgetCheck,
    };
  }
}

let sharedRouter: { fingerprint: string; router: AiProviderRouter } | null = null;

function computeConfigFingerprint(config: AiRouterConfig): string {
  return JSON.stringify({
    order: config.providerOrder,
    liveDemo: config.liveDemoEnabled,
    slots: config.slots.map((s) => ({
      id: s.slotId,
      enabled: s.enabled,
      model: s.model,
      scope: s.quotaScopeKey,
      // Hash-free non-secret key presence/length fingerprint
      keyLen: s.apiKey.length,
    })),
    timeout: config.requestTimeoutMs,
    maxAttempts: config.maxAttempts,
    deadline: config.totalDeadlineMs,
  });
}

/**
 * Returns a process-local singleton router so circuit-breaker/cooldown states
 * persist across warm requests within the same server instance.
 */
export function getSharedAiRouter(): AiProviderRouter {
  const config = loadAiRouterConfig();
  const fingerprint = computeConfigFingerprint(config);
  if (!sharedRouter || sharedRouter.fingerprint !== fingerprint) {
    sharedRouter = {
      fingerprint,
      router: new AiProviderRouter({ config }),
    };
  }
  return sharedRouter.router;
}

export function resetSharedAiRouterForTests(): void {
  sharedRouter = null;
}
