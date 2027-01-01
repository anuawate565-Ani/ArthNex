import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resetRateLimitStore } from "../rateLimit.ts";
import type { SecurityLogger } from "../security/errors.ts";
import {
  type ExtractHandlerDeps,
  handleExtractInvoice,
} from "../security/extractHandler.ts";

const TEST_GROQ_KEY = "test-groq-secret-key-do-not-leak";
const VALID_TOKEN = "valid-user-jwt-token-do-not-leak";
const NO_SANDBOX_TOKEN = "valid-user-no-sandbox-jwt";
const OTHER_USER_TOKEN = "valid-other-user-jwt";
const SANDBOX_A_ID = "44444444-4444-4444-8444-444444444001";
const SANDBOX_B_ID = "44444444-4444-4444-8444-444444444002";

const SAMPLE_TEXT =
  "Supplier: Apex Precision Tools\nInvoice No: APX-1\nDelivery Date: 2027-02-10\nAmount: ₹1,00,000";

function makeLogger() {
  const logs: string[] = [];
  const logger: SecurityLogger = {
    info: (event, fields) =>
      logs.push(JSON.stringify({ level: "info", event, ...fields })),
    warn: (event, fields) =>
      logs.push(JSON.stringify({ level: "warn", event, ...fields })),
    error: (event, fields) =>
      logs.push(JSON.stringify({ level: "error", event, ...fields })),
  };
  return { logger, logs };
}

function makeDeps(overrides: Partial<ExtractHandlerDeps> = {}) {
  let groqCalls = 0;
  const { logger, logs } = makeLogger();
  const deps: ExtractHandlerDeps = {
    authVerifier: {
      async getUser(token) {
        if (token === VALID_TOKEN)
          return {
            user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        if (token === NO_SANDBOX_TOKEN)
          return {
            user: { id: "user-no-sb", isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        if (token === OTHER_USER_TOKEN)
          return {
            user: { id: "user-b", isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        return { user: null, error: true };
      },
    },
    async findOwnedWorkspace(userId, requestedCompanyId) {
      const id =
        userId === "user-a" ? SANDBOX_A_ID : userId === "user-b" ? SANDBOX_B_ID : null;
      if (!id || (requestedCompanyId && requestedCompanyId !== id)) return null;
      return { id, ownerId: userId, isSandbox: false };
    },
    groqApiKey: TEST_GROQ_KEY,
    logger,
    fetchImpl: (async (url: string | URL | Request) => {
      assert.equal(String(url), "https://api.groq.com/openai/v1/chat/completions");
      groqCalls++;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  vendor_name: "Apex Precision Tools",
                  invoice_number: "APX-1",
                  amount: 100000,
                  delivery_date: "2027-02-10",
                  enterprise_tier: "Unknown",
                  activity_type: "Unknown",
                  has_written_agreement: false,
                  agreed_credit_days: 0,
                  detected_defect_dispute: false,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch,
    ...overrides,
  };
  return { deps, logs, getGroqCalls: () => groqCalls };
}

function makeRequest(params: { token?: string; body?: unknown; ip?: string }) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-forwarded-for": params.ip ?? "203.0.113.10",
  };
  if (params.token !== undefined) {
    headers.authorization = `Bearer ${params.token}`;
  }
  return new Request("https://app.example/api/extract-invoice", {
    method: "POST",
    headers,
    body: JSON.stringify(
      params.body ?? { text: SAMPLE_TEXT, isScannedPdfWithoutText: false }
    ),
  });
}

describe("POST /api/extract-invoice security handler", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetRateLimitStore();
    globalThis.fetch = (async () => {
      throw new Error("Unmocked outbound network request forbidden in tests");
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("Test 1: missing Authorization header returns 401 and makes zero Groq calls", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(makeRequest({}), deps);
    assert.equal(res.status, 401);
    assert.equal(getGroqCalls(), 0);
  });

  it("Test 2: invalid or expired token returns 401 and makes zero Groq calls", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(makeRequest({ token: "expired-token" }), deps);
    assert.equal(res.status, 401);
    assert.equal(getGroqCalls(), 0);
  });

  it("Test 3: valid token with owned regular workspace and existing payload succeeds via mocked Groq", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(makeRequest({ token: VALID_TOKEN }), deps);
    assert.equal(res.status, 200);
    assert.equal(getGroqCalls(), 1);
    assert.equal(res.body.source, "groq");
  });

  it("Test 4: valid token with no owned sandbox returns 404 and makes zero Groq calls", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(
      makeRequest({ token: NO_SANDBOX_TOKEN }),
      deps
    );
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "No editable sandbox found for this account.");
    assert.equal(getGroqCalls(), 0);
  });

  it("Test 5: valid token specifying another user's sandbox returns 404 and makes zero Groq calls", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(
      makeRequest({
        token: VALID_TOKEN,
        body: {
          text: SAMPLE_TEXT,
          isScannedPdfWithoutText: false,
          sandboxId: SANDBOX_B_ID,
        },
      }),
      deps
    );
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "No editable sandbox found for this account.");
    assert.equal(getGroqCalls(), 0);
  });

  it("Test 6: oversized text or wrong optional fileType/fileSizeBytes returns 400 and zero Groq calls", async () => {
    const { deps, getGroqCalls } = makeDeps();

    const oversized = await handleExtractInvoice(
      makeRequest({
        token: VALID_TOKEN,
        body: { text: "A".repeat(50001), isScannedPdfWithoutText: false },
      }),
      deps
    );
    assert.equal(oversized.status, 400);

    const wrongType = await handleExtractInvoice(
      makeRequest({
        token: VALID_TOKEN,
        body: {
          text: SAMPLE_TEXT,
          isScannedPdfWithoutText: false,
          fileType: "exe",
        },
      }),
      deps
    );
    assert.equal(wrongType.status, 400);

    const wrongSize = await handleExtractInvoice(
      makeRequest({
        token: VALID_TOKEN,
        body: {
          text: SAMPLE_TEXT,
          isScannedPdfWithoutText: false,
          fileSizeBytes: 11 * 1024 * 1024,
        },
      }),
      deps
    );
    assert.equal(wrongSize.status, 400);
    assert.equal(getGroqCalls(), 0);
  });

  it("preserves 422 OCR_REQUIRED for empty scanned PDFs", async () => {
    const { deps, getGroqCalls } = makeDeps();
    const res = await handleExtractInvoice(
      makeRequest({
        token: VALID_TOKEN,
        body: { text: "", isScannedPdfWithoutText: true },
      }),
      deps
    );
    assert.equal(res.status, 422);
    assert.equal(res.body.code, "OCR_REQUIRED");
    assert.equal(getGroqCalls(), 0);
  });

  it("dual rate limit: enforces IP limit, user limit across IPs, and blocks multi-account IP bypass", async () => {
    let clock = 1_000_000;
    const anonUsers = new Map<string, string>();
    for (let i = 0; i < 30; i++) {
      anonUsers.set(`anon-token-${i}`, `anon-user-${i}`);
    }

    const { deps, getGroqCalls } = makeDeps({
      nowMs: () => clock,
      authVerifier: {
        async getUser(token) {
          if (token === VALID_TOKEN)
            return {
              user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          const anonId = anonUsers.get(token);
          if (anonId)
            return {
              user: { id: anonId, isAnonymous: false, emailConfirmed: true },
              error: false,
            };
          return { user: null, error: true };
        },
      },
      async findOwnedWorkspace(userId) {
        return { id: `sandbox-${userId}`, ownerId: userId, isSandbox: false };
      },
    });

    // Multi-account IP bypass test: 25 distinct anonymous users from same IP pass, 26th fails with 429
    for (let i = 0; i < 25; i++) {
      const r = await handleExtractInvoice(
        makeRequest({ token: `anon-token-${i}`, ip: "198.51.100.5" }),
        deps
      );
      assert.equal(r.status, 200);
      clock += 1000; // advance 1s per call -> oldest at 1_000_000 expires at 1_060_000
    }
    const blockedIp = await handleExtractInvoice(
      makeRequest({ token: "anon-token-25", ip: "198.51.100.5" }),
      deps
    );
    assert.equal(blockedIp.status, 429);
    assert.equal(blockedIp.headers?.["Retry-After"], "35"); // 60 - 25 = 35s left
    assert.equal(getGroqCalls(), 25);

    // Per-user limit across distinct IPs (each IP stays well under 25)
    resetRateLimitStore();
    clock = 2_000_000;
    for (let i = 0; i < 25; i++) {
      const r = await handleExtractInvoice(
        makeRequest({ token: VALID_TOKEN, ip: `192.0.2.${i + 1}` }),
        deps
      );
      assert.equal(r.status, 200);
      clock += 1000;
    }
    const blockedUser = await handleExtractInvoice(
      makeRequest({ token: VALID_TOKEN, ip: "192.0.2.200" }),
      deps
    );
    assert.equal(blockedUser.status, 429);
    assert.equal(blockedUser.headers?.["Retry-After"], "35");
  });

  it("Test 23: error responses and logs never leak secrets or JWTs", async () => {
    const { deps, logs } = makeDeps({
      fetchImpl: (async () =>
        new Response(`upstream error ${TEST_GROQ_KEY}`, { status: 500 })) as typeof fetch,
    });

    const okRes = await handleExtractInvoice(makeRequest({ token: VALID_TOKEN }), deps);
    const combined = JSON.stringify(okRes) + logs.join("\n");
    assert.doesNotMatch(combined, new RegExp(TEST_GROQ_KEY));
    assert.doesNotMatch(combined, new RegExp(VALID_TOKEN));
  });

  it("(F-13.A) enforces same-origin validation on browser-originated POST requests while permitting non-browser clients", async () => {
    const { deps, getGroqCalls } = makeDeps();

    const crossOriginReq = new Request("https://app.example/api/extract-invoice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${VALID_TOKEN}`,
        origin: "https://attacker.example",
        host: "app.example",
      },
      body: JSON.stringify({
        text: "Invoice No: INV-1\nAmount: ₹5,000\nDelivery Date: 2027-03-01",
      }),
    });
    const res403 = await handleExtractInvoice(crossOriginReq, deps);
    assert.equal(res403.status, 403);
    assert.equal(getGroqCalls(), 0);

    const sameOriginReq = new Request("https://app.example/api/extract-invoice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${VALID_TOKEN}`,
        origin: "https://app.example",
        host: "app.example",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({
        text: "Invoice No: INV-1\nAmount: ₹5,000\nDelivery Date: 2027-03-01",
      }),
    });
    const res200 = await handleExtractInvoice(sameOriginReq, deps);
    assert.equal(res200.status, 200);
  });
});
