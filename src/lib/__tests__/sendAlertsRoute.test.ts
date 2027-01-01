import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resetRateLimitStore } from "../rateLimit.ts";
import {
  type AlertCompanyRow,
  type AlertInvoiceRow,
  type AlertsHandlerDeps,
  type AlertsRepository,
  handleCronSendAlerts,
  handleUserSendAlerts,
} from "../security/alertsHandler.ts";
import { GENERIC_ERRORS, type SecurityLogger } from "../security/errors.ts";

const TEST_CRON_SECRET = "test-cron-secret-value-123456";
const TEST_BREVO_KEY = "test-brevo-api-key-do-not-leak";
const TEST_USER_A_TOKEN = "test-user-a-jwt-do-not-leak";
const TEST_USER_B_TOKEN = "test-user-b-jwt-do-not-leak";
const CONFIGURED_RECIPIENT = "alerts-cfo@example.com";

const USER_A_COMPANY_UUID = "11111111-1111-4111-8111-111111111111";
const USER_B_COMPANY_UUID = "22222222-2222-4222-8222-222222222222";
const PROD_COMPANY_UUID = "33333333-3333-4333-8333-333333333333";
const MISSING_COMPANY_UUID = "99999999-9999-4999-8999-999999999999";

function anonCompanyUuid(i: number): string {
  return `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
}

const USER_A_COMPANY: AlertCompanyRow = {
  id: USER_A_COMPANY_UUID,
  owner_id: "user-a",
  is_sandbox: false,
  name: "Company A",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  rbi_bank_rate_override: null,
};

const PROD_COMPANY: AlertCompanyRow = {
  id: PROD_COMPANY_UUID,
  owner_id: "user-prod",
  is_sandbox: false,
  name: "Prod Co",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  rbi_bank_rate_override: null,
};

const OTHER_USER_COMPANY: AlertCompanyRow = {
  id: USER_B_COMPANY_UUID,
  owner_id: "user-b",
  is_sandbox: true,
  name: "Sandbox B",
  tax_regime: "ITA_2025_37_2_G",
  tax_slab_rate: 25.168,
  rbi_bank_rate_override: null,
};

function makeInvoice(companyId: string, invNum: string): AlertInvoiceRow {
  return {
    id: `inv-${companyId}`,
    company_id: companyId,
    invoice_number: invNum,
    amount: 500000,
    final_statutory_payment_deadline: "2027-03-27",
    rule_applied_note: "Contractual Credit (45d)",
    status: "Pending",
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    vendors: {
      name: "Apex Precision Tools",
      udyam_number: "UDYAM-MH-26-0048291",
      is_43bh_eligible: true,
    },
  };
}

function makeDeps(overrides: Partial<AlertsHandlerDeps> = {}) {
  let brevoCalls: Array<{ to: string; subject: string }> = [];
  let userAuthCalls = 0;
  const processedCompanyIds: string[] = [];
  const logs: string[] = [];
  const companies = [USER_A_COMPANY, OTHER_USER_COMPANY, PROD_COMPANY];

  const logger: SecurityLogger = {
    info: (event, fields) =>
      logs.push(JSON.stringify({ level: "info", event, ...fields })),
    warn: (event, fields) =>
      logs.push(JSON.stringify({ level: "warn", event, ...fields })),
    error: (event, fields) =>
      logs.push(JSON.stringify({ level: "error", event, ...fields })),
  };

  const deps: AlertsHandlerDeps = {
    logger,
    nowMs: () => Date.parse("2027-03-23T09:00:00Z"),
    sleepMs: async () => {},
    env: {
      cronSecret: TEST_CRON_SECRET,
      brevoApiKey: TEST_BREVO_KEY,
      brevoSenderEmail: "sender@example.com",
      alertRecipientEmail: CONFIGURED_RECIPIENT,
    },
    authVerifier: {
      async getUser(token) {
        userAuthCalls++;
        if (token === TEST_USER_A_TOKEN)
          return {
            user: { id: "user-a", isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        if (token === TEST_USER_B_TOKEN)
          return {
            user: { id: "user-b", isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        if (token.startsWith("anon-tok-")) {
          return {
            user: { id: `anon-u-${token}`, isAnonymous: false, emailConfirmed: true },
            error: false,
          };
        }
        return { user: null, error: true };
      },
    },
    repo: {
      async findOwnedCompany(companyId, userId) {
        return companies.find((c) => c.id === companyId && c.owner_id === userId) ?? null;
      },
      async listProductionCompanies() {
        return companies.filter((c) => c.owner_id !== null && c.is_sandbox === false);
      },
      async listRbiBankRates() {
        return [
          {
            id: "r1",
            rate_percent: 6.25,
            effective_from: "2026-12-04",
            effective_to: null,
            source_url: "https://www.rbi.org.in",
            verified_at: "2026-12-04T00:00:00Z",
            verification_status: "VERIFIED",
          },
        ];
      },
      async listPendingInvoices(companyId) {
        processedCompanyIds.push(companyId);
        return [makeInvoice(companyId, `INV-${companyId}`)];
      },
      async claimInvoiceAlert() {
        return true;
      },
      async markInvoiceAlertSent() {
        return { status: "updated" };
      },
      async releaseInvoiceAlertClaim() {
        return { status: "released" };
      },
    },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(url), "https://api.brevo.com/v3/smtp/email");
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        to: Array<{ email: string }>;
        subject: string;
      };
      brevoCalls.push({ to: parsed.to[0]?.email ?? "", subject: parsed.subject });
      return new Response(JSON.stringify({ messageId: "<brevo-msg-001@test>" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
    ...overrides,
  };

  return {
    deps,
    logs,
    processedCompanyIds,
    getBrevoCalls: () => brevoCalls,
    getUserAuthCalls: () => userAuthCalls,
    resetCounters: () => {
      brevoCalls = [];
    },
  };
}

function makePost(params: { token?: string; body?: unknown; ip?: string }) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-forwarded-for": params.ip ?? "203.0.113.20",
  };
  if (params.token !== undefined) {
    headers.authorization = `Bearer ${params.token}`;
  }
  return new Request("https://app.example/api/send-alerts", {
    method: "POST",
    headers,
    body: JSON.stringify(
      params.body ?? { companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" }
    ),
  });
}

function makeGet(token?: string, ip = "203.0.113.20") {
  const headers: Record<string, string> = { "x-forwarded-for": ip };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  return new Request("https://app.example/api/send-alerts", {
    method: "GET",
    headers,
  });
}

describe("/api/send-alerts security handlers (GET cron & POST user)", () => {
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

  it("Tests 7 & 8: foreign-owned and nonexistent companies return identical 404 and zero emails", async () => {
    const { deps, getBrevoCalls } = makeDeps();

    const foreignRes = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_B_COMPANY_UUID } }),
      deps
    );
    const missingRes = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: MISSING_COMPANY_UUID } }),
      deps
    );

    assert.equal(foreignRes.status, 404);
    assert.equal(missingRes.status, 404);
    assert.deepEqual(foreignRes.body, missingRes.body);
    assert.equal(getBrevoCalls().length, 0);
  });

  it("Test 9: recipientEmail present (string, empty, or null) returns 400 and sends no email", async () => {
    const { deps, getBrevoCalls } = makeDeps();

    for (const val of ["attacker@evil.example", "", null]) {
      const res = await handleUserSendAlerts(
        makePost({
          token: TEST_USER_A_TOKEN,
          body: { companyId: USER_A_COMPANY_UUID, recipientEmail: val },
        }),
        deps
      );
      assert.equal(res.status, 400);
    }
    assert.equal(getBrevoCalls().length, 0);
  });

  it("Test 10: ignores mode/type/source/cron/trigger fields and processes only the single owned company", async () => {
    const { deps, processedCompanyIds, getBrevoCalls } = makeDeps();
    const res = await handleUserSendAlerts(
      makePost({
        token: TEST_USER_A_TOKEN,
        body: {
          companyId: USER_A_COMPANY_UUID,
          asOfDate: "2027-03-23",
          mode: "cron",
          type: "batch",
          source: "vercel-cron",
          cron: true,
          trigger: "all",
        },
      }),
      deps
    );
    assert.equal(res.status, 200);
    assert.deepEqual(processedCompanyIds, [USER_A_COMPANY_UUID]);
    assert.equal(getBrevoCalls().length, 1);
    assert.equal(getBrevoCalls()[0]?.to, CONFIGURED_RECIPIENT);
    assert.equal(res.body.recipient, "a***@example.com");
  });

  it("Tests 11, 12, 13, 15: GET cron auth missing, equal-len mismatch, diff-len mismatch, and unset secret", async () => {
    const { deps } = makeDeps();

    assert.equal((await handleCronSendAlerts(makeGet(), deps)).status, 401);
    assert.equal(
      (await handleCronSendAlerts(makeGet("X".repeat(TEST_CRON_SECRET.length)), deps))
        .status,
      401
    );
    assert.equal((await handleCronSendAlerts(makeGet("short"), deps)).status, 401);

    const unsetDeps = makeDeps({ env: { ...deps.env, cronSecret: "" } });
    const unsetRes = await handleCronSendAlerts(
      makeGet(TEST_CRON_SECRET),
      unsetDeps.deps
    );
    assert.equal(unsetRes.status, 500);
    assert.equal(unsetDeps.processedCompanyIds.length, 0);
  });

  it("Test 14: valid user JWT rejected on GET cron; CRON_SECRET rejected on POST before getUser()", async () => {
    const { deps, getUserAuthCalls, getBrevoCalls } = makeDeps();

    const getWithUser = await handleCronSendAlerts(makeGet(TEST_USER_A_TOKEN), deps);
    assert.equal(getWithUser.status, 401);

    const postWithCron = await handleUserSendAlerts(
      makePost({ token: TEST_CRON_SECRET }),
      deps
    );
    assert.equal(postWithCron.status, 401);
    assert.equal(getUserAuthCalls(), 0);
    assert.equal(getBrevoCalls().length, 0);
  });

  it("Test 16: valid GET cron processes production companies only and skips sandboxes", async () => {
    const { deps, processedCompanyIds, getBrevoCalls } = makeDeps();
    const res = await handleCronSendAlerts(makeGet(TEST_CRON_SECRET), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(processedCompanyIds, [USER_A_COMPANY_UUID, PROD_COMPANY_UUID]);
    assert.equal(processedCompanyIds.includes(USER_B_COMPANY_UUID), false);
    assert.equal(getBrevoCalls().length, 2);
    assert.equal(getBrevoCalls()[0]?.to, CONFIGURED_RECIPIENT);
  });

  it("dual rate limit: IP limit, user limit across IPs, multi-account IP block, and cron independence", async () => {
    let clock = Date.parse("2027-03-23T09:00:00Z");
    const { deps, getBrevoCalls } = makeDeps({
      nowMs: () => clock,
      repo: {
        ...makeDeps().deps.repo,
        async findOwnedCompany(companyId, userId) {
          if (companyId === USER_A_COMPANY_UUID && userId === "user-a")
            return USER_A_COMPANY;
          if (
            companyId.startsWith("00000000-0000-4000-8000-") &&
            userId.startsWith("anon-u-")
          ) {
            return { ...USER_A_COMPANY, id: companyId, owner_id: userId };
          }
          return null;
        },
      },
    });

    // Multi-account IP bypass blocked on 11th request from same IP
    for (let i = 0; i < 10; i++) {
      const r = await handleUserSendAlerts(
        makePost({
          token: `anon-tok-${i}`,
          body: { companyId: anonCompanyUuid(i), asOfDate: "2027-03-23" },
          ip: "198.51.100.77",
        }),
        deps
      );
      assert.equal(r.status, 200);
      clock += 1000;
    }
    const ipBlocked = await handleUserSendAlerts(
      makePost({
        token: "anon-tok-10",
        body: { companyId: anonCompanyUuid(10), asOfDate: "2027-03-23" },
        ip: "198.51.100.77",
      }),
      deps
    );
    assert.equal(ipBlocked.status, 429);
    assert.equal(ipBlocked.headers?.["Retry-After"], "50"); // 60 - 10 = 50s

    // User limit across distinct IPs
    resetRateLimitStore();
    clock = Date.parse("2027-03-23T10:00:00Z");
    for (let i = 0; i < 10; i++) {
      const r = await handleUserSendAlerts(
        makePost({
          token: TEST_USER_A_TOKEN,
          body: { companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" },
          ip: `192.0.2.${i + 1}`,
        }),
        deps
      );
      assert.equal(r.status, 200);
      clock += 2000;
    }
    const userBlocked = await handleUserSendAlerts(
      makePost({
        token: TEST_USER_A_TOKEN,
        body: { companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" },
        ip: "192.0.2.250",
      }),
      deps
    );
    assert.equal(userBlocked.status, 429);
    assert.equal(userBlocked.headers?.["Retry-After"], "40"); // 60 - 20 = 40s

    // GET cron from the same exhausted IP succeeds unaffected
    const cronRes = await handleCronSendAlerts(
      makeGet(TEST_CRON_SECRET, "192.0.2.1"),
      deps
    );
    assert.equal(cronRes.status, 200);
    assert.ok(getBrevoCalls().length >= 21);
  });

  it("Test 23: redacted error responses and logs contain no secrets, JWTs, or unmasked emails", async () => {
    const { deps, logs } = makeDeps({
      fetchImpl: (async () =>
        new Response(`brevo secret failure ${TEST_BREVO_KEY}`, {
          status: 500,
        })) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );
    assert.equal(res.status, 502);

    const combined = JSON.stringify(res) + logs.join("\n");
    assert.doesNotMatch(combined, new RegExp(TEST_BREVO_KEY));
    assert.doesNotMatch(combined, new RegExp(TEST_CRON_SECRET));
    assert.doesNotMatch(combined, new RegExp(TEST_USER_A_TOKEN));
    assert.doesNotMatch(combined, new RegExp(CONFIGURED_RECIPIENT));
  });
});

describe("P0 Finding 2: alert claim ownership & retries", () => {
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

  function createStatefulAlertRepo() {
    const state = {
      sent: false,
      claimedAt: null as string | null,
      claimToken: null as string | null,
    };

    const repo: AlertsRepository = {
      async findOwnedCompany(companyId, userId) {
        return companyId === USER_A_COMPANY_UUID && userId === "user-a"
          ? USER_A_COMPANY
          : null;
      },
      async listProductionCompanies() {
        return [PROD_COMPANY];
      },
      async listRbiBankRates() {
        return [
          {
            id: "r1",
            rate_percent: 6.25,
            effective_from: "2026-12-04",
            effective_to: null,
            source_url: "https://www.rbi.org.in",
            verified_at: "2026-12-04T00:00:00Z",
            verification_status: "VERIFIED",
          },
        ];
      },
      async listPendingInvoices(companyId) {
        return [
          {
            ...makeInvoice(companyId, `INV-${companyId}`),
            alert_5d_sent: state.sent,
            alert_5d_claimed_at: state.claimedAt,
          },
        ];
      },
      async claimInvoiceAlert({ claimToken, claimNowIso, staleClaimCutoffIso }) {
        if (state.sent) return false;
        if (state.claimedAt !== null && state.claimedAt >= staleClaimCutoffIso) {
          return false;
        }
        state.claimedAt = claimNowIso;
        state.claimToken = claimToken;
        return true;
      },
      async markInvoiceAlertSent({ claimToken }) {
        if (state.sent || state.claimToken !== claimToken) {
          return { status: "lost_ownership" };
        }
        state.sent = true;
        state.claimToken = null;
        return { status: "updated" };
      },
      async releaseInvoiceAlertClaim({ claimToken }) {
        if (state.sent || state.claimToken !== claimToken) {
          return { status: "lost_ownership" };
        }
        state.claimedAt = null;
        state.claimToken = null;
        return { status: "released" };
      },
    };

    return { repo, state };
  }

  it("1. generates a unique UUID claimToken per attempt and passes it through claim, finalize, and release", async () => {
    const seenTokens: string[] = [];
    const finalizedTokens: string[] = [];
    const releasedTokens: string[] = [];
    let attempt = 0;

    const { deps } = makeDeps({
      repo: {
        ...makeDeps().deps.repo,
        async claimInvoiceAlert({ claimToken }) {
          seenTokens.push(claimToken);
          return true;
        },
        async markInvoiceAlertSent({ claimToken }) {
          finalizedTokens.push(claimToken);
          return { status: "updated" };
        },
        async releaseInvoiceAlertClaim({ claimToken }) {
          releasedTokens.push(claimToken);
          return { status: "released" };
        },
      },
      fetchImpl: (async () => {
        attempt++;
        if (attempt === 1) {
          return new Response("fail", { status: 500 });
        }
        return new Response(JSON.stringify({ messageId: "<msg-ok>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const first = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );
    assert.equal(first.status, 502);

    const second = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );
    assert.equal(second.status, 200);

    assert.equal(seenTokens.length, 2);
    assert.notEqual(seenTokens[0], seenTokens[1]);
    assert.match(
      seenTokens[0],
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    assert.deepEqual(releasedTokens, [seenTokens[0]]);
    assert.deepEqual(finalizedTokens, [seenTokens[1]]);
  });

  it("2. two concurrent workers on the same invoice: only one claims and sends, the other skips", async () => {
    const { repo, state } = createStatefulAlertRepo();
    let brevoCount = 0;

    const { deps } = makeDeps({
      repo,
      fetchImpl: (async () => {
        brevoCount++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ messageId: "<msg-concurrent>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const [res1, res2] = await Promise.all([
      handleCronSendAlerts(makeGet(TEST_CRON_SECRET), deps),
      handleCronSendAlerts(makeGet(TEST_CRON_SECRET), deps),
    ]);

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(brevoCount, 1);
    assert.equal(state.sent, true);
    assert.equal(Number(res1.body.sentCount) + Number(res2.body.sentCount), 1);
    assert.equal(Number(res1.body.skippedCount) + Number(res2.body.skippedCount), 1);
  });

  it("3. stale worker release is blocked (lost_ownership) and cannot clobber newer worker's claim", async () => {
    const { repo, state } = createStatefulAlertRepo();
    let clock = Date.parse("2027-03-23T09:00:00Z");
    let workerAContinue!: () => void;
    const workerABlocked = new Promise<void>((resolve) => {
      workerAContinue = resolve;
    });
    let workerACalledBrevo = false;

    const { deps: depsA, logs: logsA } = makeDeps({
      repo,
      nowMs: () => clock,
      generateClaimToken: () => "11111111-1111-4111-8111-111111111111",
      fetchImpl: (async () => {
        workerACalledBrevo = true;
        await workerABlocked;
        return new Response("stale failure", { status: 500 });
      }) as typeof fetch,
    });

    const { deps: depsB } = makeDeps({
      repo,
      nowMs: () => clock,
      generateClaimToken: () => "22222222-2222-4222-8222-222222222222",
      fetchImpl: (async () => {
        return new Response(JSON.stringify({ messageId: "<msg-worker-b>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    // Worker A claims at t=0 and stalls in Brevo
    const workerAPromise = handleCronSendAlerts(makeGet(TEST_CRON_SECRET), depsA);
    while (!workerACalledBrevo) {
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.equal(state.claimToken, "11111111-1111-4111-8111-111111111111");

    // Advance past 2-minute lease; Worker B reclaims and succeeds
    clock += 121_000;
    const resB = await handleCronSendAlerts(makeGet(TEST_CRON_SECRET), depsB);
    assert.equal(resB.status, 200);
    assert.equal(resB.body.sentCount, 1);
    assert.equal(state.sent, true);

    // Unblock Worker A: release with stale token returns lost_ownership
    workerAContinue();
    const resA = await workerAPromise;
    assert.equal(resA.status, 502);
    assert.equal(state.sent, true);
    assert.ok(logsA.some((l) => l.includes("alerts.release_claim_lost_ownership")));
  });

  it("4. stale worker Brevo 201 + lost_ownership: 0 retries, no release, logs uncertain external delivery", async () => {
    let finalizeCalls = 0;
    let releaseCalls = 0;

    const { deps, logs } = makeDeps({
      generateClaimToken: () => "11111111-1111-4111-8111-111111111111",
      repo: {
        ...makeDeps().deps.repo,
        async claimInvoiceAlert() {
          return true;
        },
        async markInvoiceAlertSent() {
          finalizeCalls++;
          return { status: "lost_ownership" };
        },
        async releaseInvoiceAlertClaim() {
          releaseCalls++;
          return { status: "released" };
        },
      },
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );

    assert.equal(res.status, 502);
    assert.equal(finalizeCalls, 1);
    assert.equal(releaseCalls, 0);
    const failed = res.body.failed as Array<Record<string, unknown>>;
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.outcome, "uncertain_ownership_lost");
    assert.equal(failed[0]?.error, GENERIC_ERRORS.alertOwnershipLostAfterSend);
    assert.notEqual(failed[0]?.error, GENERIC_ERRORS.emailDeliveryFailed);
    assert.ok(logs.some((l) => l.includes("alerts.brevo_sent_ownership_lost")));
  });

  it("5. Brevo 201 + transient db_error: retries DB finalization only (3x) and never resends Brevo", async () => {
    let brevoCalls = 0;
    let finalizeCalls = 0;
    const tokensSeen: string[] = [];

    const { deps } = makeDeps({
      generateClaimToken: () => "33333333-3333-4333-8333-333333333333",
      repo: {
        ...makeDeps().deps.repo,
        async claimInvoiceAlert() {
          return true;
        },
        async markInvoiceAlertSent({ claimToken }) {
          finalizeCalls++;
          tokensSeen.push(claimToken);
          if (finalizeCalls < 3) {
            return { status: "db_error" };
          }
          return { status: "updated" };
        },
      },
      fetchImpl: (async () => {
        brevoCalls++;
        return new Response(JSON.stringify({ messageId: "<msg-retry-ok>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.sentCount, 1);
    assert.equal(brevoCalls, 1);
    assert.equal(finalizeCalls, 3);
    assert.deepEqual(tokensSeen, [
      "33333333-3333-4333-8333-333333333333",
      "33333333-3333-4333-8333-333333333333",
      "33333333-3333-4333-8333-333333333333",
    ]);
  });

  it("6. Brevo 201 + persistent db_error: stops after 3 DB attempts, never resends Brevo, does not release claim", async () => {
    let brevoCalls = 0;
    let finalizeCalls = 0;
    let releaseCalls = 0;

    const { deps } = makeDeps({
      repo: {
        ...makeDeps().deps.repo,
        async claimInvoiceAlert() {
          return true;
        },
        async markInvoiceAlertSent() {
          finalizeCalls++;
          return { status: "db_error" };
        },
        async releaseInvoiceAlertClaim() {
          releaseCalls++;
          return { status: "released" };
        },
      },
      fetchImpl: (async () => {
        brevoCalls++;
        return new Response(JSON.stringify({ messageId: "<msg-db-down>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );

    assert.equal(res.status, 502);
    assert.equal(brevoCalls, 1);
    assert.equal(finalizeCalls, 3);
    assert.equal(releaseCalls, 0);
    const failed = res.body.failed as Array<Record<string, unknown>>;
    assert.equal(failed[0]?.outcome, "db_finalize_failed");
    assert.equal(failed[0]?.error, GENERIC_ERRORS.alertStateUpdateFailed);
  });

  it("7. pre-delivery failure releases claim for retry; ambiguous AbortError preserves claim (A4)", async () => {
    // 7a. Confirmed pre-delivery network error (ECONNREFUSED) releases claim safely
    const preDelivery = createStatefulAlertRepo();
    let callNum = 0;
    const preDeps = makeDeps({
      repo: preDelivery.repo,
      fetchImpl: (async () => {
        callNum++;
        if (callNum === 1) {
          const err = new Error("Connection refused") as Error & { code?: string };
          err.code = "ECONNREFUSED";
          throw err;
        }
        return new Response(JSON.stringify({ messageId: "<msg-recovered>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const first = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      preDeps.deps
    );
    assert.equal(first.status, 502);
    assert.equal(preDelivery.state.claimedAt, null);
    assert.equal(preDelivery.state.claimToken, null);
    assert.equal(preDelivery.state.sent, false);

    const second = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      preDeps.deps
    );
    assert.equal(second.status, 200);
    assert.equal(second.body.sentCount, 1);
    assert.equal(preDelivery.state.sent, true);

    // 7b. Ambiguous AbortError timeout MUST keep claim locked (no unsafe blind resend!)
    const ambiguous = createStatefulAlertRepo();
    const ambDeps = makeDeps({
      repo: ambiguous.repo,
      fetchImpl: (async () => {
        throw new DOMException("Aborted", "AbortError");
      }) as typeof fetch,
    });

    const ambRes = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      ambDeps.deps
    );
    assert.equal(ambRes.status, 502);
    assert.notEqual(ambiguous.state.claimedAt, null);
    assert.notEqual(ambiguous.state.claimToken, null);
    assert.equal(ambiguous.state.sent, false);
  });

  it("8. POST enforces same-origin (403 on cross-site/mismatched origin, 200 on same-origin and missing Origin); GET cron is exempt", async () => {
    const { deps, getUserAuthCalls, getBrevoCalls } = makeDeps();

    // Cross-site sec-fetch-site -> 403 before auth
    const crossSiteReq = new Request("https://app.example/api/send-alerts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${TEST_USER_A_TOKEN}`,
        "sec-fetch-site": "cross-site",
        host: "app.example",
      },
      body: JSON.stringify({ companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" }),
    });
    const crossSiteRes = await handleUserSendAlerts(crossSiteReq, deps);
    assert.equal(crossSiteRes.status, 403);
    assert.equal(crossSiteRes.body.error, GENERIC_ERRORS.forbiddenOrigin);

    // Mismatched Origin vs Host -> 403 before auth
    const foreignOriginReq = new Request("https://app.example/api/send-alerts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${TEST_USER_A_TOKEN}`,
        origin: "https://evil.example",
        host: "app.example",
      },
      body: JSON.stringify({ companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" }),
    });
    const foreignOriginRes = await handleUserSendAlerts(foreignOriginReq, deps);
    assert.equal(foreignOriginRes.status, 403);
    assert.equal(getUserAuthCalls(), 0);
    assert.equal(getBrevoCalls().length, 0);

    // Same-origin POST -> 200
    const sameOriginReq = new Request("https://app.example/api/send-alerts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${TEST_USER_A_TOKEN}`,
        origin: "https://app.example",
        host: "app.example",
        "sec-fetch-site": "same-origin",
        "x-forwarded-for": "203.0.113.21",
      },
      body: JSON.stringify({ companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" }),
    });
    const sameOriginRes = await handleUserSendAlerts(sameOriginReq, deps);
    assert.equal(sameOriginRes.status, 200);

    // Missing Origin POST (non-browser client) -> 200
    const noOriginRes = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, ip: "203.0.113.22" }),
      deps
    );
    assert.equal(noOriginRes.status, 200);

    // GET Cron with cross-site/foreign origin is NOT blocked by same-origin check
    const cronReq = new Request("https://app.example/api/send-alerts", {
      method: "GET",
      headers: {
        authorization: `Bearer ${TEST_CRON_SECRET}`,
        origin: "https://vercel-cron.internal",
        host: "app.example",
        "sec-fetch-site": "cross-site",
      },
    });
    const cronRes = await handleCronSendAlerts(cronReq, deps);
    assert.equal(cronRes.status, 200);
  });

  it("9. markInvoiceAlertSent throwing after HTTP 201 retries DB 3x, calls Brevo 1x, and never releases claim", async () => {
    const { repo, state } = createStatefulAlertRepo();
    let brevoCalls = 0;
    let finalizeAttempts = 0;
    let releaseCalls = 0;

    const { deps, logs } = makeDeps({
      repo: {
        ...repo,
        async markInvoiceAlertSent() {
          finalizeAttempts++;
          throw new Error("Unexpected Supabase client exception");
        },
        async releaseInvoiceAlertClaim(params) {
          releaseCalls++;
          return repo.releaseInvoiceAlertClaim(params);
        },
      },
      fetchImpl: (async () => {
        brevoCalls++;
        return new Response(JSON.stringify({ messageId: "<msg-post201-throw>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );

    assert.equal(res.status, 502);
    assert.equal(brevoCalls, 1);
    assert.equal(finalizeAttempts, 3);
    assert.equal(releaseCalls, 0);
    assert.notEqual(state.claimedAt, null);
    assert.notEqual(state.claimToken, null);
    const failed = res.body.failed as Array<Record<string, unknown>>;
    assert.equal(failed[0]?.outcome, "db_finalize_failed");
    assert.equal(failed[0]?.error, GENERIC_ERRORS.alertStateUpdateFailed);
    assert.ok(logs.some((l) => l.includes("alerts.mark_sent_failed")));
  });

  it("10. sleepMs throwing after HTTP 201 never releases claim and calls Brevo exactly once", async () => {
    const { repo, state } = createStatefulAlertRepo();
    let brevoCalls = 0;
    let finalizeAttempts = 0;
    let releaseCalls = 0;

    const { deps, logs } = makeDeps({
      sleepMs: async () => {
        throw new Error("Timer/sleep failure");
      },
      repo: {
        ...repo,
        async markInvoiceAlertSent() {
          finalizeAttempts++;
          return { status: "db_error" };
        },
        async releaseInvoiceAlertClaim(params) {
          releaseCalls++;
          return repo.releaseInvoiceAlertClaim(params);
        },
      },
      fetchImpl: (async () => {
        brevoCalls++;
        return new Response(JSON.stringify({ messageId: "<msg-sleep-throw>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({ token: TEST_USER_A_TOKEN, body: { companyId: USER_A_COMPANY_UUID } }),
      deps
    );

    assert.equal(res.status, 502);
    assert.equal(brevoCalls, 1);
    assert.equal(finalizeAttempts, 1);
    assert.equal(releaseCalls, 0);
    assert.notEqual(state.claimedAt, null);
    assert.notEqual(state.claimToken, null);
    const failed = res.body.failed as Array<Record<string, unknown>>;
    assert.equal(failed[0]?.outcome, "db_finalize_failed");
    assert.equal(failed[0]?.error, GENERIC_ERRORS.alertStateUpdateFailed);
    assert.ok(logs.some((l) => l.includes("alerts.mark_sent_failed")));
  });

  it("(F-09) rejects malformed, empty, null, or numeric companyId with 400 before DB lookup", async () => {
    let lookupCalls = 0;
    const { deps } = makeDeps({
      repo: {
        ...makeDeps().deps.repo,
        async findOwnedCompany() {
          lookupCalls++;
          return USER_A_COMPANY;
        },
      },
    });

    for (const badId of [
      "not-a-uuid",
      "",
      null,
      12345,
      "11111111-1111-4111-8111-11111111111",
    ]) {
      const res = await handleUserSendAlerts(
        makePost({ token: TEST_USER_A_TOKEN, body: { companyId: badId } }),
        deps
      );
      assert.equal(res.status, 400);
    }
    assert.equal(lookupCalls, 0);
  });

  it("(F-08) calculates alert tax impact on remaining ₹1,00,000 balance after ₹9,00,000 partial payment and skips confirmed duplicates", async () => {
    let capturedHtml = "";
    const partialInvoice: AlertInvoiceRow = {
      ...makeInvoice(USER_A_COMPANY_UUID, "PART-10L"),
      amount: 1000000,
      paid_amount: 900000,
      duplicate_status: "none",
    };
    const duplicateInvoice: AlertInvoiceRow = {
      ...makeInvoice(USER_A_COMPANY_UUID, "DUP-EXCL"),
      id: "inv-dup-excl",
      amount: 500000,
      paid_amount: 0,
      duplicate_status: "confirmed_duplicate",
    };

    const { deps } = makeDeps({
      repo: {
        ...makeDeps().deps.repo,
        async listPendingInvoices() {
          return [partialInvoice, duplicateInvoice];
        },
      },
      fetchImpl: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          htmlContent: string;
        };
        capturedHtml = parsed.htmlContent;
        return new Response(JSON.stringify({ messageId: "<msg-partial>" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await handleUserSendAlerts(
      makePost({
        token: TEST_USER_A_TOKEN,
        body: { companyId: USER_A_COMPANY_UUID, asOfDate: "2027-03-23" },
      }),
      deps
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.sentCount, 1);
    assert.match(capturedHtml, /1,00,000/);
    assert.match(capturedHtml, /25,168/);
    assert.doesNotMatch(capturedHtml, /DUP-EXCL/);
  });
});
