export const PUBLIC_DEMO_COMPANY_ID = "00000000-0000-0000-0000-000000000001";

export type ExtractionAccessMode =
  | "registered_live"
  | "registered_sandbox_simulation"
  | "anonymous_sandbox_simulation"
  | "denied";

export type AccountType = "anonymous" | "registered" | "unknown";

export type ExtractionAccessReason =
  | "authorized_registered_owner"
  | "authorized_anonymous_sandbox"
  | "unauthenticated"
  | "unknown_account_type"
  | "no_workspace"
  | "public_demo_readonly"
  | "unauthorized_workspace"
  | "anonymous_non_sandbox_blocked"
  | "email_unverified";

export interface ExtractionAccessDecision {
  allowed: boolean;
  mode: ExtractionAccessMode;
  reason: ExtractionAccessReason;
}

export interface DashboardSessionState {
  userId: string | null;
  email: string | null;
  fullName: string | null;
  accountType: AccountType;
  isAnonymous: boolean | null;
  emailConfirmed: boolean;
}

export function deriveAccountType(
  rawIsAnonymous: unknown,
  explicitAccountType?: AccountType
): AccountType {
  if (typeof rawIsAnonymous !== "boolean" || explicitAccountType === "unknown")
    return "unknown";
  if (explicitAccountType === "anonymous" || explicitAccountType === "registered") {
    if (
      rawIsAnonymous !== undefined &&
      (typeof rawIsAnonymous !== "boolean" ||
        (explicitAccountType === "anonymous") !== rawIsAnonymous)
    ) {
      return "unknown";
    }
    return explicitAccountType;
  }
  if (rawIsAnonymous === true) return "anonymous";
  if (rawIsAnonymous === false) return "registered";
  return "unknown";
}

export function deriveDashboardSessionState(
  user:
    | {
        id?: unknown;
        email?: unknown;
        is_anonymous?: unknown;
        email_confirmed_at?: unknown;
        user_metadata?: unknown;
      }
    | null
    | undefined
): DashboardSessionState {
  if (!user || typeof user.id !== "string" || !user.id.trim()) {
    return {
      userId: null,
      email: null,
      fullName: null,
      accountType: "unknown",
      isAnonymous: null,
      emailConfirmed: false,
    };
  }
  const accountType = deriveAccountType(user.is_anonymous);
  const meta =
    user.user_metadata && typeof user.user_metadata === "object"
      ? (user.user_metadata as Record<string, unknown>)
      : {};
  const fullName =
    typeof meta.full_name === "string" && meta.full_name.trim()
      ? meta.full_name.trim()
      : null;

  return {
    userId: user.id.trim(),
    email: typeof user.email === "string" && user.email.trim() ? user.email.trim() : null,
    fullName,
    accountType,
    isAnonymous:
      accountType === "anonymous" ? true : accountType === "registered" ? false : null,
    emailConfirmed:
      typeof user.email_confirmed_at === "string" &&
      Number.isFinite(Date.parse(user.email_confirmed_at)),
  };
}

export function resolveSessionTransitionAction(
  prev: DashboardSessionState,
  next: DashboardSessionState
): {
  signedOut: boolean;
  resetDrawer: boolean;
  reloadWorkspace: boolean;
} {
  if (!next.userId) {
    return { signedOut: true, resetDrawer: true, reloadWorkspace: false };
  }
  if (prev.userId !== null && prev.userId !== next.userId) {
    return { signedOut: false, resetDrawer: true, reloadWorkspace: true };
  }
  if (
    prev.userId === null ||
    prev.accountType !== next.accountType ||
    prev.emailConfirmed !== next.emailConfirmed
  ) {
    return {
      signedOut: false,
      resetDrawer: prev.accountType !== next.accountType,
      reloadWorkspace: true,
    };
  }
  return { signedOut: false, resetDrawer: false, reloadWorkspace: false };
}

/**
 * Single-source-of-truth invoice extraction permission evaluator shared by
 * frontend gating (`page.tsx` / `AddInvoiceDrawer`) and backend authorization
 * (`POST /api/extract-invoice` / `extractHandler.ts`).
 *
 * Fail-closed guarantees (NEW-01 & P2-01):
 * - Unauthenticated users, missing workspaces, and `PUBLIC_DEMO_COMPANY_ID` are denied.
 * - Unknown, null, undefined, string, numeric, or malformed account-type claims are
 *   strictly DENIED (`unknown_account_type`) — NEVER coerced to anonymous or registered.
 * - Workspace ownership MUST match (`companyOwnerId === userId`).
 * - Anonymous Judge Demo sessions require EXPLICIT `isAnonymous === true`,
 *   ownership of an `isSandbox === true` workspace, and deterministic simulation opt-in.
 * - Registered users require EXPLICIT `isAnonymous === false`, verified email
 *   (`emailConfirmed === true`), and workspace ownership.
 */
export function evaluateInvoiceExtractionAccess(input: {
  userId: string | null | undefined;
  isAnonymous: unknown;
  accountType?: AccountType;
  emailConfirmed: boolean | null | undefined;
  companyId: string | null | undefined;
  companyOwnerId: string | null | undefined;
  companyIsSandbox: boolean | null | undefined;
  allowAnonymousDemoSimulation?: boolean;
}): ExtractionAccessDecision {
  const uid = (input.userId ?? "").trim();
  if (!uid) {
    return { allowed: false, mode: "denied", reason: "unauthenticated" };
  }

  // P2-01: Reject missing, null, undefined, string, numeric, or malformed account types.
  const accountType = deriveAccountType(input.isAnonymous, input.accountType);
  if (accountType === "unknown") {
    return { allowed: false, mode: "denied", reason: "unknown_account_type" };
  }

  const cid = (input.companyId ?? "").trim();
  if (!cid) {
    return { allowed: false, mode: "denied", reason: "no_workspace" };
  }

  if (cid === PUBLIC_DEMO_COMPANY_ID) {
    return { allowed: false, mode: "denied", reason: "public_demo_readonly" };
  }

  const ownerId = (input.companyOwnerId ?? "").trim();
  if (!ownerId || ownerId !== uid) {
    return { allowed: false, mode: "denied", reason: "unauthorized_workspace" };
  }

  if (accountType === "anonymous") {
    if (input.allowAnonymousDemoSimulation !== true || input.companyIsSandbox !== true) {
      return {
        allowed: false,
        mode: "denied",
        reason: "anonymous_non_sandbox_blocked",
      };
    }
    return {
      allowed: true,
      mode: "anonymous_sandbox_simulation",
      reason: "authorized_anonymous_sandbox",
    };
  }

  if (input.emailConfirmed !== true) {
    return { allowed: false, mode: "denied", reason: "email_unverified" };
  }

  if (typeof input.companyIsSandbox !== "boolean")
    return { allowed: false, mode: "denied", reason: "unauthorized_workspace" };
  return {
    allowed: true,
    mode: input.companyIsSandbox ? "registered_sandbox_simulation" : "registered_live",
    reason: "authorized_registered_owner",
  };
}

export function canUseInvoiceExtraction(
  input: Parameters<typeof evaluateInvoiceExtractionAccess>[0]
): boolean {
  return evaluateInvoiceExtractionAccess(input).allowed;
}

export interface PasswordStrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: "Too short" | "Weak" | "Fair" | "Good" | "Strong";
  valid: boolean;
  feedback: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESERVED_DEMO_LABEL_PATTERN = /\((?:demo|judge sandbox)\)/gi;

/**
 * Produces a safe, non-empty workspace name guaranteed to satisfy migration 016/017
 * length (2–120 chars) and reserved-label restrictions (AUD-M-03).
 */
export function sanitizeWorkspaceNameFallback(
  pendingCompanyName: string | null | undefined,
  fullName: string | null | undefined
): string {
  const cleanCandidate = (raw: string | null | undefined): string =>
    (raw ?? "")
      .replace(RESERVED_DEMO_LABEL_PATTERN, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);

  const fromCompany = cleanCandidate(pendingCompanyName);
  if (fromCompany.length >= 2) return fromCompany;

  const cleanFullName = cleanCandidate(fullName);
  if (cleanFullName.length >= 2) {
    return `${cleanFullName} Workspace`.slice(0, 120);
  }

  return "My ArthNex Workspace";
}

export function validateEmailFormat(email: string): string | null {
  const clean = email.trim();
  if (!clean) return "Email address is required.";
  if (!EMAIL_PATTERN.test(clean)) return "Enter a valid email address.";
  return null;
}

export function validatePasswordStrength(password: string): PasswordStrengthResult {
  if (!password || password.length < 8) {
    return {
      score: 0,
      label: "Too short",
      valid: false,
      feedback: "Use at least 8 characters.",
    };
  }
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);
  const variety = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;

  if (!((hasLower || hasUpper) && hasDigit)) {
    return {
      score: 1,
      label: "Weak",
      valid: false,
      feedback: "Include both letters and at least one number.",
    };
  }

  if (password.length >= 12 && variety >= 4) {
    return {
      score: 4,
      label: "Strong",
      valid: true,
      feedback: "Strong password.",
    };
  }
  if (password.length >= 10 && variety >= 3) {
    return {
      score: 3,
      label: "Good",
      valid: true,
      feedback: "Good password strength.",
    };
  }
  return {
    score: 2,
    label: "Fair",
    valid: true,
    feedback: "Acceptable. Add uppercase letters or symbols for extra strength.",
  };
}

export function validateLoginInput(input: {
  email: string;
  password: string;
}): string | null {
  const emailErr = validateEmailFormat(input.email);
  if (emailErr) return emailErr;
  if (!input.password) return "Password is required.";
  return null;
}

export function validateSignupInput(input: {
  fullName: string;
  companyName: string;
  email: string;
  password: string;
  confirmPassword: string;
}): string | null {
  const cleanName = input.fullName.trim();
  if (cleanName.length < 2 || cleanName.length > 100) {
    return "Full name must be between 2 and 100 characters.";
  }

  const cleanCompany = input.companyName.trim();
  if (cleanCompany.length < 2 || cleanCompany.length > 120) {
    return "Company / workspace name must be between 2 and 120 characters.";
  }
  if (/\(demo\)|\(judge sandbox\)/i.test(cleanCompany)) {
    return "Company name cannot contain reserved demo labels.";
  }

  const emailErr = validateEmailFormat(input.email);
  if (emailErr) return emailErr;

  const strength = validatePasswordStrength(input.password);
  if (!strength.valid) return strength.feedback;

  if (input.password !== input.confirmPassword) {
    return "Password confirmation does not match.";
  }

  return null;
}

export function mapAuthErrorMessage(
  err: unknown,
  fallback = "Authentication request failed. Please try again."
): string {
  const raw =
    typeof err === "string"
      ? err
      : err && typeof err === "object" && "message" in err
        ? String((err as { message?: unknown }).message ?? "")
        : "";
  const lower = raw.toLowerCase();

  if (!raw) return fallback;
  if (lower.includes("invalid login credentials")) {
    return "Invalid email or password.";
  }
  if (lower.includes("email not confirmed")) {
    return "Please verify your email address before signing in.";
  }
  if (lower.includes("user already registered") || lower.includes("already exists")) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (lower.includes("anonymous") && lower.includes("disabled")) {
    return "Per-visitor anonymous demo sign-in is disabled in Supabase Auth settings.";
  }
  if (lower.includes("rate limit") || lower.includes("too many requests")) {
    return "Too many authentication attempts. Please wait a moment and try again.";
  }
  if (
    lower.includes("expired") ||
    lower.includes("otp") ||
    lower.includes("invalid token")
  ) {
    return "This link is invalid or has expired. Please request a new password reset link.";
  }
  if (lower.includes("same_password") || lower.includes("different from the old")) {
    return "Choose a new password that differs from your previous password.";
  }
  if (lower.includes("weak password") || lower.includes("at least")) {
    return "Password does not meet the minimum security requirements.";
  }
  if (lower.includes("failed to fetch") || lower.includes("network")) {
    return "Unable to reach the authentication service. Check your connection and try again.";
  }
  return fallback;
}
