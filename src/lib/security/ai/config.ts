import { resolveGroqModelConfig } from "../groqConfig.ts";
import type { AiCredentialSlotConfig, AiRouterConfig, AiSlotId } from "./types.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite";
export const ALL_SLOT_IDS: readonly AiSlotId[] = [
  "groq-1",
  "gemini-1",
  "groq-2",
  "gemini-2",
] as const;

const VALID_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,127}$/;

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseBoolEnv(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined || raw === null) return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  return fallback;
}

export function resolveGeminiModelConfig(explicitOverride?: string): {
  model: string;
  usedDefault: boolean;
  invalidOverride: boolean;
} {
  const raw =
    explicitOverride !== undefined ? explicitOverride : process.env.GEMINI_MODEL;
  if (raw === undefined || raw === null || !raw.trim()) {
    return { model: DEFAULT_GEMINI_MODEL, usedDefault: true, invalidOverride: false };
  }
  const trimmed = raw.trim();
  if (!VALID_MODEL_ID_REGEX.test(trimmed)) {
    return { model: DEFAULT_GEMINI_MODEL, usedDefault: true, invalidOverride: true };
  }
  return { model: trimmed, usedDefault: false, invalidOverride: false };
}

export function parseProviderOrder(raw: string | undefined): AiSlotId[] {
  if (!raw || !raw.trim()) return [...ALL_SLOT_IDS];
  const validSet = new Set<string>(ALL_SLOT_IDS);
  const seen = new Set<AiSlotId>();
  const ordered: AiSlotId[] = [];
  for (const piece of raw.split(",")) {
    const candidate = piece.trim().toLowerCase();
    if (validSet.has(candidate) && !seen.has(candidate as AiSlotId)) {
      const slot = candidate as AiSlotId;
      seen.add(slot);
      ordered.push(slot);
    }
  }
  return ordered.length > 0 ? ordered : [...ALL_SLOT_IDS];
}

function parseDisabledSlots(raw: string | undefined): Set<AiSlotId> {
  const set = new Set<AiSlotId>();
  if (!raw || !raw.trim()) return set;
  const validSet = new Set<string>(ALL_SLOT_IDS);
  for (const piece of raw.split(",")) {
    const candidate = piece.trim().toLowerCase();
    if (validSet.has(candidate)) {
      set.add(candidate as AiSlotId);
    }
  }
  return set;
}

/**
 * Optional mapping of slotId -> quotaScopeKey (e.g. "groq-2=groq-org-1")
 * so multiple keys sharing an organization/account quota never rotate around
 * provider rate limits.
 */
function parseQuotaScopeOverrides(raw: string | undefined): Map<AiSlotId, string> {
  const map = new Map<AiSlotId, string>();
  if (!raw || !raw.trim()) return map;
  const validSet = new Set<string>(ALL_SLOT_IDS);
  for (const pair of raw.split(",")) {
    const [rawSlot, rawScope] = pair.split("=").map((s) => s.trim());
    if (rawSlot && rawScope && validSet.has(rawSlot.toLowerCase())) {
      map.set(rawSlot.toLowerCase() as AiSlotId, rawScope.slice(0, 64));
    }
  }
  return map;
}

export interface LoadAiRouterConfigOverrides {
  groqApiKeyLegacy?: string;
  groqModelLegacy?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Server-only configuration loader for the multi-provider AI router.
 *
 * Security & policy guarantees:
 * - Never prints, returns to clients, or duplicates identical credentials across slots.
 * - `GROQ_API_KEY_1` takes precedence over legacy `GROQ_API_KEY` for slot `groq-1`.
 * - Duplicate keys across slots (e.g. `GROQ_API_KEY_2 === GROQ_API_KEY_1`) are rejected/disabled
 *   so identical accounts cannot silently masquerade as independent backup capacity.
 * - `AI_LIVE_DEMO_ENABLED` defaults to `false` (fail-closed zero spend on anonymous demo).
 */
export function loadAiRouterConfig(
  overrides: LoadAiRouterConfigOverrides = {}
): AiRouterConfig {
  const env = overrides.env ?? process.env;

  const groqModel = resolveGroqModelConfig(overrides.groqModelLegacy ?? env.GROQ_MODEL);
  const geminiModel = resolveGeminiModelConfig(env.GEMINI_MODEL);

  const requestTimeoutMs = clampInt(env.AI_REQUEST_TIMEOUT_MS, 8_000, 1_000, 25_000);
  const maxOutputTokens = clampInt(env.AI_MAX_OUTPUT_TOKENS, 1024, 128, 2_048);
  const maxInputTokens = clampInt(env.AI_MAX_INPUT_TOKENS, 4_000, 500, 16_000);
  const disabledSlots = parseDisabledSlots(env.AI_DISABLED_SLOTS);
  const quotaScopes = parseQuotaScopeOverrides(env.AI_SHARED_QUOTA_SLOTS);

  const groqKey1 = (
    env.GROQ_API_KEY_1?.trim() ||
    overrides.groqApiKeyLegacy?.trim() ||
    env.GROQ_API_KEY?.trim() ||
    ""
  ).trim();
  const groqKey2Raw = env.GROQ_API_KEY_2?.trim() || "";
  const geminiKey1 = env.GEMINI_API_KEY_1?.trim() || "";
  const geminiKey2Raw = env.GEMINI_API_KEY_2?.trim() || "";

  const makeSlot = (
    slotId: AiSlotId,
    provider: "groq" | "gemini",
    apiKey: string,
    model: string,
    duplicateOf?: string
  ): AiCredentialSlotConfig => {
    const quotaScopeKey = quotaScopes.get(slotId) ?? `${provider}:${slotId}`;
    if (disabledSlots.has(slotId)) {
      return {
        provider,
        slotId,
        apiKey: "",
        model,
        enabled: false,
        disabledReason: "explicitly_disabled_by_config",
        quotaScopeKey,
        maxOutputTokens,
        defaultTimeoutMs: requestTimeoutMs,
      };
    }
    if (!apiKey) {
      return {
        provider,
        slotId,
        apiKey: "",
        model,
        enabled: false,
        disabledReason: "not_configured",
        quotaScopeKey,
        maxOutputTokens,
        defaultTimeoutMs: requestTimeoutMs,
      };
    }
    if (duplicateOf && apiKey === duplicateOf) {
      return {
        provider,
        slotId,
        apiKey: "",
        model,
        enabled: false,
        disabledReason: "duplicate_credential_disabled",
        quotaScopeKey,
        maxOutputTokens,
        defaultTimeoutMs: requestTimeoutMs,
      };
    }
    return {
      provider,
      slotId,
      apiKey,
      model,
      enabled: true,
      quotaScopeKey,
      maxOutputTokens,
      defaultTimeoutMs: requestTimeoutMs,
    };
  };

  const slots: AiCredentialSlotConfig[] = [
    makeSlot("groq-1", "groq", groqKey1, groqModel.model),
    makeSlot("gemini-1", "gemini", geminiKey1, geminiModel.model),
    makeSlot("groq-2", "groq", groqKey2Raw, groqModel.model, groqKey1),
    makeSlot("gemini-2", "gemini", geminiKey2Raw, geminiModel.model, geminiKey1),
  ];

  return {
    providerOrder: parseProviderOrder(env.AI_PROVIDER_ORDER),
    slots,
    liveDemoEnabled: parseBoolEnv(env.AI_LIVE_DEMO_ENABLED, false),
    requestTimeoutMs,
    maxAttempts: clampInt(env.AI_MAX_ATTEMPTS, 4, 1, 4),
    totalDeadlineMs: clampInt(env.AI_TOTAL_DEADLINE_MS, 15_000, 2_000, 30_000),
    maxInputChars: maxInputTokens * 4,
    maxOutputTokens,
    cooldownBaseMs: clampInt(env.AI_COOLDOWN_BASE_MS, 30_000, 1_000, 600_000),
    cooldownMaxMs: clampInt(env.AI_COOLDOWN_MAX_MS, 300_000, 5_000, 3_600_000),
    degradedFailureThreshold: clampInt(env.AI_DEGRADED_FAILURE_THRESHOLD, 2, 1, 10),
    sessionBudgetLimit: clampInt(env.AI_SESSION_BUDGET_LIMIT, 15, 1, 1_000),
    sessionBudgetWindowMs: clampInt(
      env.AI_SESSION_BUDGET_WINDOW_MS,
      3_600_000,
      10_000,
      86_400_000
    ),
    globalBudgetLimit: clampInt(env.AI_GLOBAL_BUDGET_LIMIT, 200, 1, 100_000),
    globalBudgetWindowMs: clampInt(
      env.AI_GLOBAL_BUDGET_WINDOW_MS,
      3_600_000,
      10_000,
      86_400_000
    ),
    maxHistoryTurns: clampInt(env.AI_MAX_HISTORY_TURNS, 6, 0, 12),
    maxHistoryChars: clampInt(env.AI_MAX_HISTORY_CHARS, 4_000, 200, 16_000),
    retryOnValidationFailure: parseBoolEnv(env.AI_RETRY_ON_VALIDATION_FAILURE, true),
  };
}
