import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildGeminiContents,
  createGeminiAdapter,
} from "../security/ai/adapters/gemini.ts";
import { createGroqAdapter } from "../security/ai/adapters/groq.ts";
import { loadAiRouterConfig } from "../security/ai/config.ts";
import { parseDurationToMs, parseRetryAfterMs } from "../security/ai/health.ts";
import { AiProviderRouter } from "../security/ai/router.ts";
import type { AiCredentialSlotConfig, AiSlotId } from "../security/ai/types.ts";

function makeBaseEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    GROQ_API_KEY_1: "gsk_test_slot1_secret_value",
    GEMINI_API_KEY_1: "AIza_test_slot1_secret_value",
    GROQ_API_KEY_2: "gsk_test_slot2_secret_value",
    GEMINI_API_KEY_2: "AIza_test_slot2_secret_value",
    AI_PROVIDER_ORDER: "groq-1,gemini-1,groq-2,gemini-2",
    AI_COOLDOWN_BASE_MS: "5000",
    AI_COOLDOWN_MAX_MS: "30000",
    AI_DEGRADED_FAILURE_THRESHOLD: "2",
    AI_REQUEST_TIMEOUT_MS: "2000",
    AI_TOTAL_DEADLINE_MS: "8000",
    AI_MAX_ATTEMPTS: "4",
    AI_SESSION_BUDGET_LIMIT: "10",
    AI_GLOBAL_BUDGET_LIMIT: "50",
    ...overrides,
  };
}

function groqOk(text = "Verified Groq response", tokens = 42) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: text } }],
      usage: {
        prompt_tokens: 20,
        completion_tokens: tokens - 20,
        total_tokens: tokens,
      },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "x-ratelimit-remaining-requests": "99",
        "x-ratelimit-remaining-tokens": "5000",
      },
    }
  );
}

function geminiOk(text = "Verified Gemini response", tokens = 38) {
  return new Response(
    JSON.stringify({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
      usageMetadata: {
        promptTokenCount: 18,
        candidatesTokenCount: tokens - 18,
        totalTokenCount: tokens,
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function identifySlot(url: string, init?: RequestInit): AiSlotId {
  const headers = new Headers(init?.headers);
  if (url.includes("api.groq.com")) {
    const auth = headers.get("authorization") ?? "";
    return auth.includes("slot2") ? "groq-2" : "groq-1";
  }
  const key = headers.get("x-goog-api-key") ?? "";
  return key.includes("slot2") ? "gemini-2" : "gemini-1";
}

function makeReq(overrides: Partial<Parameters<AiProviderRouter["route"]>[0]> = {}) {
  return {
    sessionKey: "u1:c1",
    systemPrompt: "System prompt",
    userPrompt: "User prompt",
    history: [],
    ...overrides,
  };
}

describe("Hybrid AI V3 — Multi-Provider Router (25 scenarios)", () => {
  it("01. primary groq-1 succeeds without calling backups", async () => {
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        called.push(identifySlot(String(url), init));
        return groqOk("Primary OK");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.slotId, "groq-1");
      assert.equal(out.provider, "groq");
      assert.equal(out.fallbackOccurred, false);
      assert.equal(out.text, "Primary OK");
    }
    assert.deepEqual(called, ["groq-1"]);
  });

  it("02. groq-1 HTTP 429 fails over to gemini-1", async () => {
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot === "groq-1") {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "15" },
          });
        }
        return geminiOk("Gemini backup OK");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.slotId, "gemini-1");
      assert.equal(out.provider, "gemini");
      assert.equal(out.fallbackOccurred, true);
      assert.equal(out.fallbackReason, "rate_limit");
    }
    assert.deepEqual(called, ["groq-1", "gemini-1"]);
  });

  it("03. groq-1 and gemini-1 fail -> fails over to groq-2", async () => {
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot === "groq-1" || slot === "gemini-1") {
          return new Response("busy", { status: 429 });
        }
        return groqOk("Groq 2 OK");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.slotId, "groq-2");
    assert.deepEqual(called, ["groq-1", "gemini-1", "groq-2"]);
  });

  it("04. first three fail -> fails over to gemini-2", async () => {
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot !== "gemini-2") return new Response("err", { status: 503 });
        return geminiOk("Gemini 2 OK");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.slotId, "gemini-2");
    assert.deepEqual(called, ["groq-1", "gemini-1", "groq-2", "gemini-2"]);
  });

  it("05. all four slots fail -> returns deterministic fallback signal", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async () => new Response("down", { status: 503 }),
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.reason, "all_providers_failed");
      assert.equal(out.attempts.length, 4);
    }
  });

  it("06. invalid API key (401) permanently disables slot and moves on", async () => {
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot === "groq-1") return new Response("invalid key", { status: 401 });
        return geminiOk("OK after 401");
      },
    });
    const first = await router.route(makeReq());
    assert.equal(first.ok, true);
    const snap = router.getHealthSnapshots().find((s) => s.slotId === "groq-1");
    assert.equal(snap?.state, "DISABLED");
    assert.equal(snap?.disabledReason, "auth_invalid");

    // Second request must skip disabled groq-1 entirely
    called.length = 0;
    const second = await router.route(makeReq());
    assert.equal(second.ok, true);
    assert.deepEqual(called, ["gemini-1"]);
  });

  it("07. forbidden / policy-denied key (403) disables slot permanently", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        if (slot === "groq-1") return new Response("forbidden", { status: 403 });
        return geminiOk();
      },
    });
    await router.route(makeReq());
    const snap = router.getHealthSnapshots().find((s) => s.slotId === "groq-1");
    assert.equal(snap?.state, "DISABLED");
    assert.equal(snap?.disabledReason, "forbidden_policy");
  });

  it("08. quota exhaustion (429 RESOURCE_EXHAUSTED) opens cooldown immediately", async () => {
    const now = 1_000_000;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      nowMs: () => now,
      jitterFn: () => 0.5,
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        if (slot === "gemini-1") {
          return new Response("exceeded your current quota RESOURCE_EXHAUSTED", {
            status: 429,
          });
        }
        return groqOk();
      },
    });
    // Force gemini-1 first
    const cfg = loadAiRouterConfig({
      env: makeBaseEnv({ AI_PROVIDER_ORDER: "gemini-1,groq-1" }),
    });
    const r2 = new AiProviderRouter({
      config: cfg,
      nowMs: () => now,
      jitterFn: () => 0.5,
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        if (slot === "gemini-1") {
          return new Response("RESOURCE_EXHAUSTED quota", { status: 429 });
        }
        return groqOk();
      },
    });
    const res = await r2.route(makeReq());
    assert.equal(res.ok, true);
    const snap = r2.getHealthSnapshots().find((s) => s.slotId === "gemini-1");
    assert.equal(snap?.state, "OPEN");
    assert.equal(snap?.lastErrorCategory, "quota_exhausted");
    assert.ok((snap?.cooldownUntilMs ?? 0) > now);
    assert.ok(router.hasAnyEligibleSlot());
  });

  it("09. upstream 5xx triggers DEGRADED then OPEN after threshold", async () => {
    let clock = 10_000;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({
        env: makeBaseEnv({ AI_DEGRADED_FAILURE_THRESHOLD: "2" }),
      }),
      nowMs: () => clock,
      jitterFn: () => 0.5,
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return new Response("server error", { status: 502 });
        }
        return geminiOk();
      },
    });
    await router.route(makeReq());
    assert.equal(
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.state,
      "DEGRADED"
    );
    clock += 100;
    await router.route(makeReq());
    assert.equal(
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.state,
      "OPEN"
    );
  });

  it("10. request timeout aborts cleanly and fails over", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_REQUEST_TIMEOUT_MS: "100" }) }),
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            });
          });
        }
        return geminiOk("Recovered after timeout");
      },
    });
    const slotCfg: AiCredentialSlotConfig = {
      provider: "groq",
      slotId: "groq-1",
      apiKey: "k",
      model: "m",
      enabled: true,
      quotaScopeKey: "groq:1",
      maxOutputTokens: 256,
      defaultTimeoutMs: 50,
    };
    const groqTimeout = await createGroqAdapter(slotCfg, {
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    }).generate({
      systemPrompt: "s",
      userPrompt: "u",
      history: [],
      temperature: 0,
      maxOutputTokens: 100,
      timeoutMs: 30,
    });
    assert.equal(groqTimeout.ok, false);
    if (!groqTimeout.ok) assert.equal(groqTimeout.category, "timeout");
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.slotId, "gemini-1");
  });

  it("11. network failure fails over safely", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          throw new TypeError("fetch failed");
        }
        return geminiOk();
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.slotId, "gemini-1");
      assert.equal(out.fallbackReason, "network");
    }
  });

  it("12. malformed JSON payload fails over", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return new Response("{not valid json", { status: 200 });
        }
        return geminiOk();
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.slotId, "gemini-1");
      assert.equal(out.fallbackReason, "malformed_response");
    }
  });

  it("13. empty response triggers failover", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "" } }] }),
            {
              status: 200,
            }
          );
        }
        return geminiOk("Gemini non-empty");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.text, "Gemini non-empty");
  });

  it("14. unsupported/hallucinated narrative fails validator and retries backup", async () => {
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv() }),
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return groqOk("Hallucinated 99999999");
        }
        return geminiOk("Verified 1200000");
      },
    });
    const out = await router.route(
      makeReq({
        validateResponse: (text) =>
          text.includes("99999999")
            ? { ok: false, reason: "hallucinated_number" }
            : { ok: true },
      })
    );
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.slotId, "gemini-1");
      assert.equal(out.fallbackReason, "validation_failed");
    }
  });

  it("15. Retry-After header honoured for cooldown duration", async () => {
    const now = 50_000;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_COOLDOWN_BASE_MS: "1000" }) }),
      nowMs: () => now,
      jitterFn: () => 0,
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return new Response("limit", {
            status: 429,
            headers: { "retry-after": "20" },
          });
        }
        return geminiOk();
      },
    });
    await router.route(makeReq());
    const snap = router.getHealthSnapshots().find((s) => s.slotId === "groq-1");
    assert.equal(snap?.cooldownUntilMs, now + 20_000);
    assert.equal(parseRetryAfterMs("12", now), 12_000);
    assert.equal(parseDurationToMs("1m30s"), 90_000);
  });

  it("16. cooldown blocks slot until expiry, then skips immediately", async () => {
    let clock = 100_000;
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_COOLDOWN_BASE_MS: "10000" }) }),
      nowMs: () => clock,
      jitterFn: () => 0.5,
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot === "groq-1") return new Response("429", { status: 429 });
        return geminiOk();
      },
    });
    await router.route(makeReq());
    called.length = 0;
    clock += 2_000;
    await router.route(makeReq());
    assert.deepEqual(called, ["gemini-1"]);
  });

  it("17. HALF_OPEN recovery restores slot to HEALTHY on probe success", async () => {
    let clock = 100_000;
    let groqHealthy = false;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_COOLDOWN_BASE_MS: "5000" }) }),
      nowMs: () => clock,
      jitterFn: () => 0,
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return groqHealthy
            ? groqOk("Recovered!")
            : new Response("429", { status: 429 });
        }
        return geminiOk();
      },
    });
    await router.route(makeReq());
    assert.equal(
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.state,
      "OPEN"
    );
    clock += 10_000;
    groqHealthy = true;
    const recovered = await router.route(makeReq());
    assert.equal(recovered.ok, true);
    if (recovered.ok) assert.equal(recovered.slotId, "groq-1");
    assert.equal(
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.state,
      "HEALTHY"
    );
  });

  it("18. HALF_OPEN probe failure re-opens circuit with increased backoff", async () => {
    let clock = 100_000;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_COOLDOWN_BASE_MS: "5000" }) }),
      nowMs: () => clock,
      jitterFn: () => 0.5,
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          return new Response("still 429", { status: 429 });
        }
        return geminiOk();
      },
    });
    await router.route(makeReq());
    const firstUntil =
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.cooldownUntilMs ??
      0;
    const firstDur = firstUntil - clock;

    clock = firstUntil + 100;
    await router.route(makeReq());
    const secondUntil =
      router.getHealthSnapshots().find((s) => s.slotId === "groq-1")?.cooldownUntilMs ??
      0;
    const secondDur = secondUntil - clock;
    assert.ok(secondDur > firstDur, "expected exponential backoff growth");
  });

  it("19. single-flight probe prevents duplicate concurrent HALF_OPEN probes", async () => {
    let clock = 100_000;
    let groqCalls = 0;
    let releaseGroq!: () => void;
    const groqGate = new Promise<void>((r) => {
      releaseGroq = r;
    });
    let failFirst = true;

    const router = new AiProviderRouter({
      config: loadAiRouterConfig({ env: makeBaseEnv({ AI_COOLDOWN_BASE_MS: "5000" }) }),
      nowMs: () => clock,
      jitterFn: () => 0,
      fetchImpl: async (url, init) => {
        if (identifySlot(String(url), init) === "groq-1") {
          groqCalls += 1;
          if (failFirst) return new Response("429", { status: 429 });
          await groqGate;
          return groqOk("Probe OK");
        }
        return geminiOk("Gemini during probe");
      },
    });

    await router.route(makeReq());
    failFirst = false;
    clock += 10_000;
    groqCalls = 0;

    const p1 = router.route(makeReq({ sessionKey: "s1" }));
    const p2 = router.route(makeReq({ sessionKey: "s2" }));
    await new Promise((r) => setTimeout(r, 15));
    releaseGroq();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(groqCalls, 1, "only one probe request may enter HALF_OPEN");
    assert.equal(r1.ok && r2.ok, true);
    if (r1.ok && r2.ok) {
      assert.equal(r1.slotId, "groq-1");
      assert.equal(r2.slotId, "gemini-1");
    }
  });

  it("20. duplicate identical credential across groq-1 and groq-2 disables groq-2", async () => {
    const cfg = loadAiRouterConfig({
      env: makeBaseEnv({
        GROQ_API_KEY_1: "same_key_123",
        GROQ_API_KEY_2: "same_key_123",
      }),
    });
    const g2 = cfg.slots.find((s) => s.slotId === "groq-2");
    assert.equal(g2?.enabled, false);
    assert.equal(g2?.disabledReason, "duplicate_credential_disabled");
  });

  it("21. shared quota scope prevents rotating into another slot sharing org quota", async () => {
    const called: AiSlotId[] = [];
    const cfg = loadAiRouterConfig({
      env: makeBaseEnv({
        AI_PROVIDER_ORDER: "groq-1,groq-2,gemini-1",
        AI_SHARED_QUOTA_SLOTS: "groq-1=org-alpha,groq-2=org-alpha",
      }),
    });
    const router = new AiProviderRouter({
      config: cfg,
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        called.push(slot);
        if (slot === "groq-1") return new Response("429", { status: 429 });
        return geminiOk("Gemini after shared-scope block");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);
    assert.deepEqual(called, ["groq-1", "gemini-1"]);
  });

  it("22. total deadline stops further failover retries once elapsed", async () => {
    let clock = 1_000;
    const called: AiSlotId[] = [];
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({
        env: makeBaseEnv({ AI_TOTAL_DEADLINE_MS: "2000", AI_REQUEST_TIMEOUT_MS: "1500" }),
      }),
      nowMs: () => clock,
      fetchImpl: async (url, init) => {
        called.push(identifySlot(String(url), init));
        clock += 2_500;
        return new Response("slow err", { status: 503 });
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, "deadline_exceeded");
    assert.deepEqual(called, ["groq-1"]);
  });

  it("23. per-session and global budgets halt inference cleanly before calling providers", async () => {
    let calls = 0;
    const router = new AiProviderRouter({
      config: loadAiRouterConfig({
        env: makeBaseEnv({ AI_SESSION_BUDGET_LIMIT: "2", AI_GLOBAL_BUDGET_LIMIT: "3" }),
      }),
      fetchImpl: async () => {
        calls += 1;
        return groqOk();
      },
    });
    assert.equal((await router.route(makeReq({ sessionKey: "a" }))).ok, true);
    assert.equal((await router.route(makeReq({ sessionKey: "a" }))).ok, true);
    const sessBlocked = await router.route(makeReq({ sessionKey: "a" }));
    assert.equal(sessBlocked.ok, false);
    if (!sessBlocked.ok) {
      assert.equal(sessBlocked.reason, "budget_exceeded");
      assert.equal(sessBlocked.budgetScope, "session");
    }
    assert.equal((await router.route(makeReq({ sessionKey: "b" }))).ok, true);
    const globalBlocked = await router.route(makeReq({ sessionKey: "c" }));
    assert.equal(globalBlocked.ok, false);
    if (!globalBlocked.ok) {
      assert.equal(globalBlocked.reason, "budget_exceeded");
      assert.equal(globalBlocked.budgetScope, "global");
    }
    assert.equal(calls, 3);
  });

  it("24. never leaks API keys in URLs, outcomes, telemetry, or health snapshots", async () => {
    const sentinel = "AIza_SUPER_SECRET_SENTINEL_KEY_999";
    let seenUrl = "";
    let seenHeaderKey = "";
    const cfg = loadAiRouterConfig({
      env: makeBaseEnv({
        AI_PROVIDER_ORDER: "gemini-1",
        GEMINI_API_KEY_1: sentinel,
      }),
    });
    const router = new AiProviderRouter({
      config: cfg,
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaderKey = new Headers(init?.headers).get("x-goog-api-key") ?? "";
        return new Response(`upstream error echoing ${sentinel}`, { status: 401 });
      },
    });
    const out = await router.route(makeReq());
    const serialized = JSON.stringify({ out, health: router.getHealthSnapshots() });
    assert.equal(seenUrl.includes(sentinel), false, "key must never be in query string");
    assert.equal(seenHeaderKey, sentinel, "key must travel via x-goog-api-key header");
    assert.equal(
      serialized.includes(sentinel),
      false,
      "key must never leak in telemetry"
    );
  });

  it("25. explicitly disabled slots and Gemini alternating-history normalization work cleanly", async () => {
    const cfg = loadAiRouterConfig({
      env: makeBaseEnv({ AI_DISABLED_SLOTS: "groq-1,groq-2" }),
    });
    const router = new AiProviderRouter({
      config: cfg,
      fetchImpl: async (url, init) => {
        const slot = identifySlot(String(url), init);
        assert.equal(slot, "gemini-1");
        return geminiOk("Gemini normalized");
      },
    });
    const out = await router.route(makeReq());
    assert.equal(out.ok, true);

    const normalized = buildGeminiContents(
      [
        { role: "assistant", content: "ignored leading model turn" },
        { role: "user", content: "first user" },
        { role: "user", content: "second user" },
        { role: "assistant", content: "assistant reply" },
      ],
      "follow-up"
    );
    assert.equal(normalized[0].role, "user");
    assert.equal(normalized[0].parts.length, 2);
    assert.equal(normalized[1].role, "model");
    assert.equal(normalized[2].role, "user");

    // Safety-blocked Gemini candidate is classified cleanly without crashing
    const gemAdapter = createGeminiAdapter(
      cfg.slots.find((s) => s.slotId === "gemini-1")!,
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }), {
            status: 200,
          }),
      }
    );
    const safetyRes = await gemAdapter.generate({
      systemPrompt: "s",
      userPrompt: "u",
      history: [],
      temperature: 0,
      maxOutputTokens: 100,
      timeoutMs: 500,
    });
    assert.equal(safetyRes.ok, false);
    if (!safetyRes.ok) assert.equal(safetyRes.category, "safety_blocked");
  });
});
