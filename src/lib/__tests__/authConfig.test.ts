import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mapAuthErrorMessage,
  sanitizeWorkspaceNameFallback,
  validateLoginInput,
  validatePasswordStrength,
  validateSignupInput,
} from "../authConfig.ts";

describe("Auth config, validation & workspace fallback safeguards", () => {
  it("sanitizes workspace name fallbacks safely (AUD-M-03)", () => {
    assert.equal(
      sanitizeWorkspaceNameFallback("Acme Precision Pvt Ltd", "Priya"),
      "Acme Precision Pvt Ltd"
    );
    assert.equal(
      sanitizeWorkspaceNameFallback("Fake Co (Judge Sandbox)", "Priya"),
      "Fake Co"
    );
    assert.equal(
      sanitizeWorkspaceNameFallback("  (Demo)  ", "Priya Deshmukh"),
      "Priya Deshmukh Workspace"
    );
    assert.equal(
      sanitizeWorkspaceNameFallback("(Judge Sandbox)", "A"),
      "My ArthNex Workspace"
    );
    assert.equal(sanitizeWorkspaceNameFallback("", ""), "My ArthNex Workspace");
    assert.equal(sanitizeWorkspaceNameFallback(null, "(Demo)"), "My ArthNex Workspace");
    assert.ok(sanitizeWorkspaceNameFallback("X".repeat(200), null).length <= 120);
  });

  it("validates login input cleanly", () => {
    assert.equal(
      validateLoginInput({ email: "", password: "Password123" }),
      "Email address is required."
    );
    assert.equal(
      validateLoginInput({ email: "not-an-email", password: "Password123" }),
      "Enter a valid email address."
    );
    assert.equal(
      validateLoginInput({ email: "owner@company.in", password: "" }),
      "Password is required."
    );
    assert.equal(
      validateLoginInput({ email: "owner@company.in", password: "Password123" }),
      null
    );
  });

  it("validates signup input including reserved demo labels and password strength", () => {
    assert.equal(validatePasswordStrength("short").valid, false);
    assert.equal(validatePasswordStrength("alllettersonly").valid, false);
    assert.equal(validatePasswordStrength("StrongPass123!").valid, true);
    assert.equal(validatePasswordStrength("StrongPass123!").label, "Strong");

    assert.equal(
      validateSignupInput({
        fullName: "A",
        companyName: "Alpha Mfg",
        email: "a@b.com",
        password: "Password1",
        confirmPassword: "Password1",
      }),
      "Full name must be between 2 and 100 characters."
    );
    assert.equal(
      validateSignupInput({
        fullName: "Aniruddha K",
        companyName: "Fake Co (Judge Sandbox)",
        email: "a@b.com",
        password: "Password1",
        confirmPassword: "Password1",
      }),
      "Company name cannot contain reserved demo labels."
    );
    assert.equal(
      validateSignupInput({
        fullName: "Aniruddha K",
        companyName: "Alpha Precision Pvt Ltd",
        email: "a@b.com",
        password: "Password1",
        confirmPassword: "Password2",
      }),
      "Password confirmation does not match."
    );
    assert.equal(
      validateSignupInput({
        fullName: "Aniruddha K",
        companyName: "Alpha Precision Pvt Ltd",
        email: "a@b.com",
        password: "Password1",
        confirmPassword: "Password1",
      }),
      null
    );
  });

  it("maps Supabase auth errors to safe user-friendly messages without leaking internals", () => {
    assert.equal(
      mapAuthErrorMessage({ message: "Invalid login credentials" }),
      "Invalid email or password."
    );
    assert.equal(
      mapAuthErrorMessage({ message: "User already registered" }),
      "An account with this email already exists. Try signing in instead."
    );
    assert.equal(
      mapAuthErrorMessage({ message: "Email not confirmed" }),
      "Please verify your email address before signing in."
    );
    assert.match(
      mapAuthErrorMessage({ message: "Anonymous sign-ins are disabled" }),
      /anonymous demo sign-in is disabled/i
    );
    assert.match(
      mapAuthErrorMessage({ message: "Token has expired or is invalid" }),
      /expired/i
    );
    assert.equal(
      mapAuthErrorMessage({ message: "secret internal stack trace" }),
      "Authentication request failed. Please try again."
    );
  });
});
