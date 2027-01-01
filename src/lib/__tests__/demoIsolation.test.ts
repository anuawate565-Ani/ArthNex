import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  deriveDashboardSessionState,
  evaluateInvoiceExtractionAccess,
  PUBLIC_DEMO_COMPANY_ID,
  resolveSessionTransitionAction,
} from "../authConfig.ts";
import { verifySupabaseUserToken, type VerifiedUser } from "../security/auth.ts";
import {
  type ExtractionWorkspace,
  handleExtractInvoice,
} from "../security/extractHandler.ts";

const OWNER_ID = "22222222-2222-4222-8222-222222222111";
const OTHER_ID = "22222222-2222-4222-8222-222222222999";
const ANON_ID = "33333333-3333-4333-8333-333333333111";

const registered = { id: OWNER_ID, isAnonymous: false, emailConfirmed: true };
const anonymous = { id: ANON_ID, isAnonymous: true, emailConfirmed: false };
const production = {
  id: "44444444-4444-4444-8444-444444444111",
  ownerId: OWNER_ID,
  isSandbox: false,
};
const registeredSandbox = {
  id: "55555555-5555-4555-8555-555555555111",
  ownerId: OWNER_ID,
  isSandbox: true,
};
const anonymousSandbox = {
  id: "66666666-6666-4666-8666-666666666111",
  ownerId: ANON_ID,
  isSandbox: true,
};
const publicDemo = {
  id: PUBLIC_DEMO_COMPANY_ID,
  ownerId: OWNER_ID,
  isSandbox: true,
};

const invoiceText = "Invoice No: DPG-2027-412\nTotal Amount: ₹5,00,000";

async function extract({
  user,
  workspace,
  body,
  allowDemo = true,
}: {
  user: VerifiedUser | null;
  workspace: ExtractionWorkspace | null;
  body: Record<string, unknown>;
  allowDemo?: boolean;
}) {
  const lookups: [string, string | null][] = [];
  let providerCalls = 0;
  const response = await handleExtractInvoice(
    new Request("https://app.example/api/extract-invoice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer test-token",
      },
      body: JSON.stringify({ text: invoiceText, ...body }),
    }),
    {
      allowAnonymousDemoSimulation: allowDemo,
      authVerifier: {
        getUser: async (token) => ({
          user: token === "test-token" ? user : null,
          error: !user,
        }),
      },
      async findOwnedWorkspace(userId, requestedCompanyId) {
        lookups.push([userId, requestedCompanyId]);
        return workspace;
      },
      rateLimiter: () => ({ allowed: true, remaining: 1, retryAfterSeconds: 0 }),
      logger: { info() {}, warn() {}, error() {} },
      groqApiKey: "unused-outside-provider-stub",
      fetchImpl: async () => {
        providerCalls++;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  invoice_number: "DPG-2027-412",
                  amount: 500000,
                }),
              },
            },
          ],
        });
      },
    }
  );
  return { response, lookups, providerCalls };
}

describe("NEW-01: invoice extraction permission and API authorization", () => {
  const cases: Array<{
    name: string;
    user: VerifiedUser | null;
    workspace: ExtractionWorkspace;
    allowDemo?: boolean;
    status: number;
    source?: "groq" | "rules_fallback";
  }> = [
    {
      name: "verified registered owner in their non-sandbox workspace",
      user: registered,
      workspace: production,
      status: 200,
      source: "groq",
    },
    {
      name: "verified registered owner in their editable sandbox",
      user: registered,
      workspace: registeredSandbox,
      status: 200,
      source: "rules_fallback",
    },
    {
      name: "anonymous Judge Demo owner in their isolated sandbox",
      user: anonymous,
      workspace: anonymousSandbox,
      status: 200,
      source: "rules_fallback",
    },
    {
      name: "anonymous account in a non-sandbox workspace",
      user: anonymous,
      workspace: { ...production, ownerId: ANON_ID },
      status: 403,
    },
    {
      name: "anonymous Judge Demo when simulation is disabled",
      user: anonymous,
      workspace: anonymousSandbox,
      allowDemo: false,
      status: 403,
    },
    {
      name: "anonymous account in someone else's sandbox",
      user: anonymous,
      workspace: registeredSandbox,
      status: 404,
    },
    {
      name: "registered owner without a verified email",
      user: { ...registered, emailConfirmed: false },
      workspace: production,
      status: 403,
    },
    {
      name: "registered account in someone else's workspace",
      user: { ...registered, id: OTHER_ID },
      workspace: production,
      status: 404,
    },
    {
      name: "signed-in user in the public demo",
      user: registered,
      workspace: publicDemo,
      status: 404,
    },
    {
      name: "unauthenticated visitor",
      user: null,
      workspace: publicDemo,
      status: 401,
    },
    {
      name: "account without an explicit registered-account flag",
      user: { ...registered, isAnonymous: undefined },
      workspace: production,
      status: 403,
    },
  ];

  for (const { name, user, workspace, allowDemo = true, status, source } of cases) {
    it(name, async () => {
      // Run the same permission evaluator the dashboard uses for the drawer.
      const { allowed: canUseExtraction, mode } = evaluateInvoiceExtractionAccess({
        userId: user?.id,
        isAnonymous: user?.isAnonymous,
        emailConfirmed: user?.emailConfirmed,
        companyId: workspace.id,
        companyOwnerId: workspace.ownerId,
        companyIsSandbox: workspace.isSandbox,
        allowAnonymousDemoSimulation: allowDemo,
      });

      // Exercise server authorization independently with an authenticated request
      // and a repository result. Client-supplied identities cannot grant access.
      const { response, lookups, providerCalls } = await extract({
        user,
        workspace,
        body: { companyId: workspace.id, ownerId: workspace.ownerId },
        allowDemo,
      });

      assert.equal(canUseExtraction, status === 200);
      assert.equal(response.status, status);
      assert.equal(providerCalls, source === "groq" ? 1 : 0);
      if (source) {
        assert.equal(response.body.source, source);
        assert.equal(response.body.demoSimulated === true, mode.endsWith("_simulation"));
        assert.deepEqual(lookups, [[user?.id, workspace.id]]);
        assert.equal(
          (response.body.data as { invoice_number: string }).invoice_number,
          "DPG-2027-412"
        );
      }
    });
  }

  it("fails closed when ownership is missing or the lookup returns a different workspace", async () => {
    for (const workspace of [null, { ...production, ownerId: "" }, registeredSandbox]) {
      const { response, providerCalls } = await extract({
        user: registered,
        workspace,
        body: { companyId: production.id },
      });
      assert.equal(response.status, 404);
      assert.equal(providerCalls, 0);
    }
  });

  it("rejects invalid or conflicting workspace selectors before lookup", async () => {
    for (const body of [
      { companyId: {} },
      { companyId: null },
      { companyId: production.id, sandboxId: registeredSandbox.id },
    ]) {
      const { response, providerCalls, lookups } = await extract({
        user: registered,
        workspace: production,
        body,
      });
      assert.equal(response.status, 404);
      assert.equal(providerCalls, 0);
      assert.deepEqual(lookups, []);
    }
  });

  it("supports the legacy workspace selector and the default lookup", async () => {
    for (const [body, expectedId] of [
      [{ sandboxId: registeredSandbox.id }, registeredSandbox.id],
      [{}, null],
    ] as const) {
      const { response, lookups } = await extract({
        user: registered,
        workspace: registeredSandbox,
        body,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(lookups, [[OWNER_ID, expectedId]]);
    }
  });

  it("requires explicit opt-in to show anonymous sandbox extraction", () => {
    const result = evaluateInvoiceExtractionAccess({
      userId: ANON_ID,
      isAnonymous: true,
      emailConfirmed: false,
      companyId: anonymousSandbox.id,
      companyOwnerId: ANON_ID,
      companyIsSandbox: true,
    });
    assert.equal(result.allowed, false);
  });

  it("P2-01: denies missing, null, string, numeric, and malformed account-type claims against both sandbox and non-sandbox workspaces with zero provider calls", async () => {
    const invalidClaims: Array<{ label: string; value: unknown }> = [
      { label: "missing undefined", value: undefined },
      { label: "array", value: [] },
      { label: "null", value: null },
      { label: "string 'false'", value: "false" },
      { label: "string 'true'", value: "true" },
      { label: "numeric 0", value: 0 },
      { label: "numeric 1", value: 1 },
      { label: "malformed object", value: { anonymous: true } },
    ];

    const workspaces: Array<{ label: string; workspace: ExtractionWorkspace }> = [
      { label: "non-sandbox production workspace", workspace: production },
      {
        label: "owned sandbox workspace",
        workspace: { ...registeredSandbox, ownerId: OWNER_ID, isSandbox: true },
      },
    ];

    for (const { label, value } of invalidClaims) {
      const verified = await verifySupabaseUserToken(
        {
          getUser: async () => ({
            user: {
              id: OWNER_ID,
              isAnonymous: value as unknown as boolean,
              emailConfirmed: true,
            },
            error: false,
          }),
        },
        "tok"
      );
      assert.equal(
        verified?.accountType,
        "unknown",
        `verifySupabaseUserToken must mark ${label} as unknown`
      );

      for (const { label: wsLabel, workspace } of workspaces) {
        const decision = evaluateInvoiceExtractionAccess({
          userId: OWNER_ID,
          isAnonymous: value,
          emailConfirmed: true,
          companyId: workspace.id,
          companyOwnerId: workspace.ownerId,
          companyIsSandbox: workspace.isSandbox,
          allowAnonymousDemoSimulation: true,
        });
        assert.equal(
          decision.allowed,
          false,
          `FE permission must fail closed for ${label} on ${wsLabel}`
        );
        assert.equal(decision.reason, "unknown_account_type");

        const { response, providerCalls, lookups } = await extract({
          user: {
            id: OWNER_ID,
            isAnonymous: value as unknown as boolean,
            emailConfirmed: true,
          },
          workspace,
          body: { companyId: workspace.id },
          allowDemo: true,
        });
        assert.equal(
          response.status,
          403,
          `API must deny ${label} on ${wsLabel} before provider/DB`
        );
        assert.equal(providerCalls, 0);
        assert.deepEqual(lookups, []);
      }
    }
  });

  it("P2-02: synchronizes dashboard identity, email confirmation, and open AddInvoiceDrawer across session transitions", () => {
    const regVerified = deriveDashboardSessionState({
      id: OWNER_ID,
      email: "owner@company.in",
      is_anonymous: false,
      email_confirmed_at: "2027-02-01T00:00:00Z",
      user_metadata: { full_name: "Priya" },
    });
    assert.equal(regVerified.accountType, "registered");
    assert.equal(regVerified.emailConfirmed, true);

    // 1. Account switch while AddInvoiceDrawer is open (Registered A -> Registered Unverified B)
    const regUnverifiedB = deriveDashboardSessionState({
      id: OTHER_ID,
      email: "other@company.in",
      is_anonymous: false,
      email_confirmed_at: null,
    });
    assert.deepEqual(resolveSessionTransitionAction(regVerified, regUnverifiedB), {
      signedOut: false,
      resetDrawer: true,
      reloadWorkspace: true,
    });
    assert.equal(
      evaluateInvoiceExtractionAccess({
        userId: regUnverifiedB.userId,
        isAnonymous: regUnverifiedB.isAnonymous,
        accountType: regUnverifiedB.accountType,
        emailConfirmed: regUnverifiedB.emailConfirmed,
        companyId: production.id,
        companyOwnerId: regUnverifiedB.userId,
        companyIsSandbox: false,
        allowAnonymousDemoSimulation: true,
      }).allowed,
      false
    );

    // 2. Account switch while drawer open (Registered A -> Anonymous Demo)
    const anonDemo = deriveDashboardSessionState({
      id: ANON_ID,
      email: null,
      is_anonymous: true,
      email_confirmed_at: null,
    });
    assert.deepEqual(resolveSessionTransitionAction(regVerified, anonDemo), {
      signedOut: false,
      resetDrawer: true,
      reloadWorkspace: true,
    });

    // 3. Same user email-verification completion (USER_UPDATED) updates permissions live
    const regBUnverified = deriveDashboardSessionState({
      id: OTHER_ID,
      email: "other@company.in",
      is_anonymous: false,
      email_confirmed_at: null,
    });
    const regBVerified = deriveDashboardSessionState({
      id: OTHER_ID,
      email: "other@company.in",
      is_anonymous: false,
      email_confirmed_at: "2027-02-02T00:00:00Z",
    });
    assert.deepEqual(resolveSessionTransitionAction(regBUnverified, regBVerified), {
      signedOut: false,
      resetDrawer: false,
      reloadWorkspace: true,
    });
    assert.equal(
      evaluateInvoiceExtractionAccess({
        userId: regBVerified.userId,
        isAnonymous: regBVerified.isAnonymous,
        accountType: regBVerified.accountType,
        emailConfirmed: regBVerified.emailConfirmed,
        companyId: production.id,
        companyOwnerId: regBVerified.userId,
        companyIsSandbox: false,
        allowAnonymousDemoSimulation: true,
      }).allowed,
      true
    );

    // 4. Logout transition clears session and resets drawer
    const emptySession = deriveDashboardSessionState(null);
    assert.deepEqual(resolveSessionTransitionAction(regVerified, emptySession), {
      signedOut: true,
      resetDrawer: true,
      reloadWorkspace: false,
    });

    // 5. Verify page.tsx wires onAuthStateChange -> syncSessionAndWorkspace and keys AddInvoiceDrawer
    const pageSrc = readFileSync(resolve(process.cwd(), "src/app/page.tsx"), "utf8");
    assert.match(pageSrc, /onAuthStateChange\(\(event,\s*session\)\s*=>/);
    assert.match(pageSrc, /syncSessionAndWorkspace\(session,\s*false\)/);
    assert.match(pageSrc, /<AddInvoiceDrawer\s+key=\{\`\$\{authUserId \?\? "none"\}/);
  });
});
