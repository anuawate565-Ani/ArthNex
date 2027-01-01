export type AiProviderId = "groq" | "gemini";

export type AiSlotId = "groq-1" | "gemini-1" | "groq-2" | "gemini-2";

export type AiHealthState = "HEALTHY" | "DEGRADED" | "OPEN" | "HALF_OPEN" | "DISABLED";

export type AiErrorCategory =
  | "rate_limit"
  | "quota_exhausted"
  | "auth_invalid"
  | "forbidden_policy"
  | "timeout"
  | "transient_5xx"
  | "network"
  | "malformed_response"
  | "empty_response"
  | "safety_blocked"
  | "bad_request"
  | "validation_failed";

export interface AiConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiUsageMetrics {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

export interface AiRateLimitSnapshot {
  remainingRequests: number | null;
  remainingTokens: number | null;
  resetRequestsMs: number | null;
  resetTokensMs: number | null;
  retryAfterMs: number | null;
}

export interface AiGenerateRequest {
  systemPrompt: string;
  userPrompt: string;
  history: AiConversationMessage[];
  maxOutputTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AiProviderSuccess {
  ok: true;
  text: string;
  provider: AiProviderId;
  slotId: AiSlotId;
  model: string;
  latencyMs: number;
  usage: AiUsageMetrics;
  rateLimit: AiRateLimitSnapshot;
}

export interface AiProviderFailure {
  ok: false;
  category: AiErrorCategory;
  retryable: boolean;
  disableSlot: boolean;
  statusCode: number | null;
  retryAfterMs: number | null;
  provider: AiProviderId;
  slotId: AiSlotId;
  model: string;
  latencyMs: number;
  message: string;
  rateLimit?: AiRateLimitSnapshot;
}

export type AiProviderResult = AiProviderSuccess | AiProviderFailure;

export interface AiCredentialSlotConfig {
  provider: AiProviderId;
  slotId: AiSlotId;
  apiKey: string;
  model: string;
  enabled: boolean;
  disabledReason?: string;
  quotaScopeKey: string;
  maxOutputTokens: number;
  defaultTimeoutMs: number;
}

export interface AiSlotHealthSnapshot {
  slotId: AiSlotId;
  provider: AiProviderId;
  model: string;
  state: AiHealthState;
  consecutiveFailures: number;
  cooldownUntilMs: number | null;
  disabledReason: string | null;
  lastErrorCategory: AiErrorCategory | null;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastSuccessAtMs: number | null;
  lastFailureAtMs: number | null;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AiProviderAdapter {
  readonly provider: AiProviderId;
  readonly slotId: AiSlotId;
  readonly model: string;
  readonly quotaScopeKey: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  generate(req: AiGenerateRequest): Promise<AiProviderResult>;
}

export interface AiAttemptTelemetry {
  provider: AiProviderId;
  slotId: AiSlotId;
  model: string;
  ok: boolean;
  category?: AiErrorCategory;
  statusCode?: number | null;
  latencyMs: number;
  skippedReason?: string;
}

export interface AiRouterConfig {
  providerOrder: AiSlotId[];
  slots: AiCredentialSlotConfig[];
  liveDemoEnabled: boolean;
  requestTimeoutMs: number;
  maxAttempts: number;
  totalDeadlineMs: number;
  maxInputChars: number;
  maxOutputTokens: number;
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  degradedFailureThreshold: number;
  sessionBudgetLimit: number;
  sessionBudgetWindowMs: number;
  globalBudgetLimit: number;
  globalBudgetWindowMs: number;
  maxHistoryTurns: number;
  maxHistoryChars: number;
  retryOnValidationFailure: boolean;
}

export interface AiBudgetCheckResult {
  allowed: boolean;
  scope?: "session" | "global";
  remainingSession?: number;
  remainingGlobal?: number;
  leaseId?: string | null;
}

export interface AiRoutingSuccess {
  ok: true;
  text: string;
  provider: AiProviderId;
  slotId: AiSlotId;
  model: string;
  fallbackOccurred: boolean;
  fallbackReason: string | null;
  latencyMs: number;
  usage: AiUsageMetrics;
  attempts: AiAttemptTelemetry[];
  budget: AiBudgetCheckResult;
}

export interface AiRoutingFailure {
  ok: false;
  reason:
    | "no_eligible_providers"
    | "budget_exceeded"
    | "input_too_large"
    | "deadline_exceeded"
    | "all_providers_failed"
    | "validation_failed";
  budgetScope?: "session" | "global";
  lastValidationReason?: string;
  latencyMs: number;
  attempts: AiAttemptTelemetry[];
  budget: AiBudgetCheckResult;
}

export type AiRoutingOutcome = AiRoutingSuccess | AiRoutingFailure;

export const EMPTY_USAGE: AiUsageMetrics = {
  promptTokens: null,
  completionTokens: null,
  totalTokens: null,
};

export const EMPTY_RATE_LIMIT: AiRateLimitSnapshot = {
  remainingRequests: null,
  remainingTokens: null,
  resetRequestsMs: null,
  resetTokensMs: null,
  retryAfterMs: null,
};
