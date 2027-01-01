import { classifyHttpStatus, parseDurationToMs, parseRetryAfterMs } from "../health.ts";
import {
  EMPTY_RATE_LIMIT,
  EMPTY_USAGE,
  type AiCredentialSlotConfig,
  type AiGenerateRequest,
  type AiProviderAdapter,
  type AiProviderResult,
  type AiRateLimitSnapshot,
} from "../types.ts";

export const GROQ_CHAT_COMPLETIONS_ENDPOINT =
  "https://api.groq.com/openai/v1/chat/completions";

function parseIntHeader(val: string | null): number | null {
  if (!val) return null;
  const n = Number.parseInt(val.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readGroqRateLimitHeaders(
  headers: Headers | undefined,
  nowMs: number
): AiRateLimitSnapshot {
  if (!headers) return { ...EMPTY_RATE_LIMIT };
  return {
    remainingRequests: parseIntHeader(headers.get("x-ratelimit-remaining-requests")),
    remainingTokens: parseIntHeader(headers.get("x-ratelimit-remaining-tokens")),
    resetRequestsMs: parseDurationToMs(headers.get("x-ratelimit-reset-requests")),
    resetTokensMs: parseDurationToMs(headers.get("x-ratelimit-reset-tokens")),
    retryAfterMs: parseRetryAfterMs(headers.get("retry-after"), nowMs),
  };
}

export function createGroqAdapter(
  config: AiCredentialSlotConfig,
  deps: { fetchImpl?: typeof fetch; nowMs?: () => number; endpoint?: string } = {}
): AiProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const endpoint = deps.endpoint ?? GROQ_CHAT_COMPLETIONS_ENDPOINT;

  return {
    provider: "groq",
    slotId: config.slotId,
    model: config.model,
    quotaScopeKey: config.quotaScopeKey,
    enabled: config.enabled,
    disabledReason: config.disabledReason,

    async generate(req: AiGenerateRequest): Promise<AiProviderResult> {
      const started = nowMs();
      const controller = new AbortController();
      let timedOut = false;

      const onOuterAbort = () => controller.abort();
      if (req.signal) {
        if (req.signal.aborted) {
          return {
            ok: false,
            category: "timeout",
            retryable: false,
            disableSlot: false,
            statusCode: null,
            retryAfterMs: null,
            provider: "groq",
            slotId: config.slotId,
            model: config.model,
            latencyMs: 0,
            message: "request_deadline_reached",
          };
        }
        req.signal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs);

      try {
        const messages = [
          { role: "system" as const, content: req.systemPrompt },
          ...req.history.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          { role: "user" as const, content: req.userPrompt },
        ];

        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: config.model,
            temperature: req.temperature,
            max_tokens: req.maxOutputTokens,
            messages,
          }),
        });

        const latencyMs = Math.max(0, nowMs() - started);
        const rateLimit = readGroqRateLimitHeaders(res.headers, nowMs());

        if (!res.ok) {
          let errSnippet = "";
          try {
            const rawText = await res.text();
            errSnippet = rawText.slice(0, 300);
          } catch {
            errSnippet = "";
          }
          const cls = classifyHttpStatus(res.status, errSnippet);
          return {
            ok: false,
            category: cls.category,
            retryable: cls.retryable,
            disableSlot: cls.disableSlot,
            statusCode: res.status,
            retryAfterMs: rateLimit.retryAfterMs,
            provider: "groq",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: `groq_http_${res.status}`,
            rateLimit,
          };
        }

        let json: unknown;
        try {
          json = await res.json();
        } catch {
          return {
            ok: false,
            category: "malformed_response",
            retryable: true,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "groq",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "groq_invalid_json",
            rateLimit,
          };
        }

        const parsed = json as {
          choices?: Array<{ message?: { content?: unknown } }>;
          usage?: {
            prompt_tokens?: unknown;
            completion_tokens?: unknown;
            total_tokens?: unknown;
          };
        };

        const rawContent = parsed?.choices?.[0]?.message?.content;
        if (typeof rawContent !== "string" || !rawContent.trim()) {
          return {
            ok: false,
            category:
              rawContent === undefined || rawContent === null
                ? "empty_response"
                : "malformed_response",
            retryable: true,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "groq",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "groq_empty_or_malformed_content",
            rateLimit,
          };
        }

        const usage = parsed.usage
          ? {
              promptTokens:
                typeof parsed.usage.prompt_tokens === "number"
                  ? parsed.usage.prompt_tokens
                  : null,
              completionTokens:
                typeof parsed.usage.completion_tokens === "number"
                  ? parsed.usage.completion_tokens
                  : null,
              totalTokens:
                typeof parsed.usage.total_tokens === "number"
                  ? parsed.usage.total_tokens
                  : null,
            }
          : { ...EMPTY_USAGE };

        return {
          ok: true,
          text: rawContent.trim(),
          provider: "groq",
          slotId: config.slotId,
          model: config.model,
          latencyMs,
          usage,
          rateLimit,
        };
      } catch (err) {
        const latencyMs = Math.max(0, nowMs() - started);
        const isAbort = timedOut || (err instanceof Error && err.name === "AbortError");
        return {
          ok: false,
          category: isAbort ? "timeout" : "network",
          retryable: true,
          disableSlot: false,
          statusCode: null,
          retryAfterMs: null,
          provider: "groq",
          slotId: config.slotId,
          model: config.model,
          latencyMs,
          message: isAbort ? "groq_timeout" : "groq_network_error",
        };
      } finally {
        clearTimeout(timer);
        if (req.signal) {
          req.signal.removeEventListener("abort", onOuterAbort);
        }
      }
    },
  };
}
