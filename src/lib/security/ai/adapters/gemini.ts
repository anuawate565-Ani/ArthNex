import { classifyHttpStatus, parseRetryAfterMs } from "../health.ts";
import {
  EMPTY_RATE_LIMIT,
  EMPTY_USAGE,
  type AiConversationMessage,
  type AiCredentialSlotConfig,
  type AiGenerateRequest,
  type AiProviderAdapter,
  type AiProviderResult,
} from "../types.ts";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

interface GeminiContent {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

/**
 * Normalizes provider-independent history into Gemini's strict alternating
 * `user` / `model` `contents` format, merging consecutive same-role messages
 * and ensuring the final turn is `user`.
 */
export function buildGeminiContents(
  history: AiConversationMessage[],
  userPrompt: string
): GeminiContent[] {
  const contents: GeminiContent[] = [];

  for (const msg of history) {
    const text = msg.content.trim();
    if (!text) continue;
    const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text });
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }

  // Gemini requires the conversation to start with a user turn.
  while (contents.length > 0 && contents[0].role !== "user") {
    contents.shift();
  }

  const prev = contents[contents.length - 1];
  if (prev && prev.role === "user") {
    prev.parts.push({ text: userPrompt });
  } else {
    contents.push({ role: "user", parts: [{ text: userPrompt }] });
  }

  return contents;
}

/**
 * Gemini REST API adapter using `models/{model}:generateContent` with the
 * `x-goog-api-key` header (never putting API keys into URL query strings).
 */
export function createGeminiAdapter(
  config: AiCredentialSlotConfig,
  deps: { fetchImpl?: typeof fetch; nowMs?: () => number; apiBase?: string } = {}
): AiProviderAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const apiBase = (deps.apiBase ?? GEMINI_API_BASE).replace(/\/+$/, "");

  return {
    provider: "gemini",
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
            provider: "gemini",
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
        const endpoint = `${apiBase}/${encodeURIComponent(config.model)}:generateContent`;
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "x-goog-api-key": config.apiKey,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: req.systemPrompt }],
            },
            contents: buildGeminiContents(req.history, req.userPrompt),
            generationConfig: {
              temperature: req.temperature,
              maxOutputTokens: req.maxOutputTokens,
            },
          }),
        });

        const latencyMs = Math.max(0, nowMs() - started);
        const retryAfterMs = parseRetryAfterMs(res.headers?.get("retry-after"), nowMs());
        const rateLimit = { ...EMPTY_RATE_LIMIT, retryAfterMs };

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
            retryAfterMs,
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: `gemini_http_${res.status}`,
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
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "gemini_invalid_json",
            rateLimit,
          };
        }

        const parsed = json as {
          candidates?: Array<{
            finishReason?: string;
            content?: { parts?: Array<{ text?: unknown }> };
          }>;
          promptFeedback?: { blockReason?: string };
          usageMetadata?: {
            promptTokenCount?: unknown;
            candidatesTokenCount?: unknown;
            totalTokenCount?: unknown;
          };
        };

        if (parsed?.promptFeedback?.blockReason) {
          return {
            ok: false,
            category: "safety_blocked",
            retryable: false,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "gemini_prompt_blocked",
            rateLimit,
          };
        }

        const candidate = parsed?.candidates?.[0];
        if (!candidate) {
          return {
            ok: false,
            category: "empty_response",
            retryable: true,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "gemini_no_candidates",
            rateLimit,
          };
        }

        if (candidate.finishReason === "SAFETY") {
          return {
            ok: false,
            category: "safety_blocked",
            retryable: false,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "gemini_candidate_safety_blocked",
            rateLimit,
          };
        }

        const parts = candidate.content?.parts ?? [];
        const text = parts
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .join("")
          .trim();

        if (!text) {
          return {
            ok: false,
            category: "empty_response",
            retryable: true,
            disableSlot: false,
            statusCode: res.status,
            retryAfterMs: null,
            provider: "gemini",
            slotId: config.slotId,
            model: config.model,
            latencyMs,
            message: "gemini_empty_text",
            rateLimit,
          };
        }

        const usage = parsed.usageMetadata
          ? {
              promptTokens:
                typeof parsed.usageMetadata.promptTokenCount === "number"
                  ? parsed.usageMetadata.promptTokenCount
                  : null,
              completionTokens:
                typeof parsed.usageMetadata.candidatesTokenCount === "number"
                  ? parsed.usageMetadata.candidatesTokenCount
                  : null,
              totalTokens:
                typeof parsed.usageMetadata.totalTokenCount === "number"
                  ? parsed.usageMetadata.totalTokenCount
                  : null,
            }
          : { ...EMPTY_USAGE };

        return {
          ok: true,
          text,
          provider: "gemini",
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
          provider: "gemini",
          slotId: config.slotId,
          model: config.model,
          latencyMs,
          message: isAbort ? "gemini_timeout" : "gemini_network_error",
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
