import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractBearerToken,
  timingSafeSecretEqual,
  verifySupabaseUserToken,
} from "../security/auth.ts";
import { maskEmail, sanitizeLogFields } from "../security/errors.ts";

describe("security auth & redaction primitives", () => {
  it("parses strict Bearer tokens and rejects missing or malformed headers", () => {
    const ok = new Request("https://app.example/api/test", {
      headers: { authorization: "Bearer token_abc_123" },
    });
    assert.equal(extractBearerToken(ok), "token_abc_123");

    for (const bad of [
      undefined,
      "",
      "Basic abc123",
      "Bearer",
      "Bearer ",
      "Bearer a b",
      "bearer lowercase_token",
    ]) {
      const req = new Request("https://app.example/api/test", {
        headers: bad === undefined ? {} : { authorization: bad },
      });
      assert.equal(extractBearerToken(req), null);
    }
  });

  it("compares secrets in constant time across equal, different, and empty lengths", () => {
    assert.equal(timingSafeSecretEqual("secret-1234", "secret-1234"), true);
    assert.equal(timingSafeSecretEqual("secret-1234", "secret-9999"), false);
    assert.equal(timingSafeSecretEqual("short", "much-longer-secret-value"), false);
    assert.equal(timingSafeSecretEqual("", "secret-1234"), false);
    assert.equal(timingSafeSecretEqual("secret-1234", ""), false);
  });

  it("verifies tokens via injected auth verifier and never trusts failures", async () => {
    const valid = await verifySupabaseUserToken(
      {
        async getUser(t) {
          return t === "good"
            ? {
                user: { id: "u-1", isAnonymous: false, emailConfirmed: true },
                error: false,
              }
            : { user: null, error: true };
        },
      },
      "good"
    );
    assert.deepEqual(valid, {
      id: "u-1",
      isAnonymous: false,
      emailConfirmed: true,
    });

    const anon = await verifySupabaseUserToken(
      {
        async getUser() {
          return { user: { id: "u-anon", isAnonymous: true }, error: false };
        },
      },
      "good-anon"
    );
    assert.deepEqual(anon, {
      id: "u-anon",
      isAnonymous: true,
      emailConfirmed: false,
    });

    const invalid = await verifySupabaseUserToken(
      {
        async getUser() {
          throw new Error("network");
        },
      },
      "bad"
    );
    assert.equal(invalid, null);
  });

  it("masks emails and redacts secret-bearing log fields", () => {
    assert.equal(maskEmail("cfo@example.com"), "c***@example.com");
    assert.equal(maskEmail("not-an-email"), "[redacted]");

    const clean = sanitizeLogFields({
      recipientEmail: "alice@company.example",
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
      apiKey: "groq-secret-key",
      note: "Failed with Bearer raw-jwt-value for bob@example.org",
      messageId: "<msg-123@brevo>",
    });

    const serialized = JSON.stringify(clean);
    assert.doesNotMatch(serialized, /alice@company\.example/);
    assert.doesNotMatch(serialized, /bob@example\.org/);
    assert.doesNotMatch(serialized, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(serialized, /groq-secret-key/);
    assert.doesNotMatch(serialized, /raw-jwt-value/);
    assert.match(serialized, /a\*\*\*@company\.example/);
    assert.match(serialized, /<msg-123@brevo>/);
  });
});
