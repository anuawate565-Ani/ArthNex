"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, CheckCircle2, Eye, EyeOff, Loader2, Lock } from "lucide-react";
import { AuthShell } from "@/components/AuthShell";
import { mapAuthErrorMessage, validatePasswordStrength } from "@/lib/authConfig";
import { getSupabaseClient } from "@/lib/supabaseClient";

const RECOVERY_FLOW_FLAG = "arthnex_recovery_verified";

function markRecoveryVerified(): void {
  try {
    window.sessionStorage.setItem(RECOVERY_FLOW_FLAG, "true");
  } catch {
    // ignore storage errors
  }
}

function clearRecoveryVerified(): void {
  try {
    window.sessionStorage.removeItem(RECOVERY_FLOW_FLAG);
  } catch {
    // ignore storage errors
  }
}

function hasRecoveryFlag(): boolean {
  try {
    return window.sessionStorage.getItem(RECOVERY_FLOW_FLAG) === "true";
  } catch {
    return false;
  }
}

function ResetPasswordInner() {
  const searchParams = useSearchParams();
  const [status, setStatus] = useState<"checking" | "ready" | "invalid" | "updated">(
    "checking"
  );
  const [linkError, setLinkError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const supabase = getSupabaseClient();

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (
        active &&
        event === "PASSWORD_RECOVERY" &&
        session &&
        session.user.is_anonymous === false
      ) {
        markRecoveryVerified();
        setStatus("ready");
      }
    });

    (async () => {
      try {
        // AUD-L-04: Strictly process explicit recovery parameters FIRST before checking
        // any cached session flag, and strip sensitive fragments only after reading them.
        const urlErr = searchParams.get("error_description") ?? searchParams.get("error");
        if (urlErr) {
          clearRecoveryVerified();
          if (active) {
            setLinkError(mapAuthErrorMessage(urlErr));
            setStatus("invalid");
          }
          return;
        }

        // 1. Implicit recovery hash (#access_token=...&refresh_token=...&type=recovery)
        if (typeof window !== "undefined" && window.location.hash) {
          const hashParams = new URLSearchParams(window.location.hash.slice(1));
          const hashErr = hashParams.get("error_description") ?? hashParams.get("error");
          const accessToken = hashParams.get("access_token");
          const refreshToken = hashParams.get("refresh_token");
          const tokenType = hashParams.get("type");

          // Strip sensitive fragment only after capturing parameters
          window.history.replaceState(null, "", window.location.pathname);

          if (hashErr) {
            clearRecoveryVerified();
            if (active) {
              setLinkError(mapAuthErrorMessage(hashErr));
              setStatus("invalid");
            }
            return;
          }

          if (accessToken && refreshToken && tokenType === "recovery") {
            const { data, error } = await supabase.auth.setSession({
              access_token: accessToken,
              refresh_token: refreshToken,
            });
            if (error || !data.session || data.session.user.is_anonymous !== false) {
              clearRecoveryVerified();
              if (active) {
                setLinkError(
                  mapAuthErrorMessage(
                    error,
                    "This recovery link is invalid or has expired."
                  )
                );
                setStatus("invalid");
              }
              return;
            }
            markRecoveryVerified();
            if (active) setStatus("ready");
            return;
          }
        }

        // 2. PKCE recovery code (?code=...)
        const code = searchParams.get("code");
        if (code) {
          const { data, error } = await supabase.auth.exchangeCodeForSession(code);
          if (typeof window !== "undefined") {
            window.history.replaceState(null, "", window.location.pathname);
          }
          if (error || !data.session || data.session.user.is_anonymous !== false) {
            clearRecoveryVerified();
            if (active) {
              setLinkError(
                mapAuthErrorMessage(
                  error,
                  "This recovery link is invalid or has expired."
                )
              );
              setStatus("invalid");
            }
            return;
          }
          markRecoveryVerified();
          if (active) setStatus("ready");
          return;
        }

        // 3. Only permit page refresh continuation if THIS tab previously completed
        // a genuine recovery-token exchange (never accept arbitrary logged-in or demo sessions).
        if (hasRecoveryFlag()) {
          const { data: sessionData } = await supabase.auth.getSession();
          if (sessionData.session && sessionData.session.user.is_anonymous === false) {
            if (active) setStatus("ready");
            return;
          }
          clearRecoveryVerified();
        }

        if (active) {
          setLinkError(
            "No valid password recovery link was verified. Request a fresh reset link to continue."
          );
          setStatus("invalid");
        }
      } catch (err) {
        clearRecoveryVerified();
        if (active) {
          setLinkError(mapAuthErrorMessage(err));
          setStatus("invalid");
        }
      }
    })();

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [searchParams]);

  const strength = validatePasswordStrength(password);

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!hasRecoveryFlag()) {
      setLinkError(
        "Your password recovery verification expired. Request a new reset link."
      );
      setStatus("invalid");
      return;
    }

    if (!strength.valid) {
      setErrorMsg(strength.feedback);
      return;
    }
    if (password !== confirmPassword) {
      setErrorMsg("Password confirmation does not match.");
      return;
    }

    setSubmitting(true);
    try {
      const supabase = getSupabaseClient();
      const { error } = await supabase.auth.updateUser({ password });
      if (error) {
        setErrorMsg(mapAuthErrorMessage(error));
        return;
      }
      clearRecoveryVerified();
      await supabase.auth.signOut().catch(() => {});
      setStatus("updated");
    } catch (err) {
      setErrorMsg(mapAuthErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (status === "checking") {
    return (
      <div className="saas-card flex min-h-[220px] items-center justify-center p-8">
        <div className="inline-flex items-center gap-2.5 text-sm text-[#CBD5E1]">
          <Loader2 className="h-4 w-4 animate-spin text-[#A78BFA]" />
          Verifying recovery link...
        </div>
      </div>
    );
  }

  if (status === "invalid") {
    return (
      <div className="saas-card animate-page-enter space-y-4 p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/30">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <h1 className="text-xl font-bold text-white">Invalid or expired link</h1>
        <p className="text-xs leading-relaxed text-[#CBD5E1]">
          {linkError ??
            "This password reset link is no longer valid. Please request a new link."}
        </p>
        <div className="flex flex-col gap-2 pt-2">
          <Link
            href="/forgot-password"
            className="arthnex-btn-primary inline-flex w-full items-center justify-center rounded-xl px-4 py-2.5 text-sm font-semibold"
          >
            Request New Reset Link
          </Link>
          <Link
            href="/login"
            className="inline-flex w-full items-center justify-center rounded-xl border border-white/15 bg-white/[0.05] px-4 py-2.5 text-xs font-semibold text-[#CBD5E1] hover:bg-white/10"
          >
            Back to Sign In
          </Link>
        </div>
      </div>
    );
  }

  if (status === "updated") {
    return (
      <div className="saas-card animate-page-enter space-y-4 p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
          <CheckCircle2 className="h-6 w-6" />
        </div>
        <h1 className="text-xl font-bold text-white">Password updated</h1>
        <p className="text-xs leading-relaxed text-[#CBD5E1]">
          Your password has been updated securely. Sign in with your new password to
          access your ArthNex workspace.
        </p>
        <Link
          href="/login"
          className="arthnex-btn-primary inline-flex w-full items-center justify-center rounded-xl px-4 py-2.5 text-sm font-semibold"
        >
          Sign In with New Password
        </Link>
      </div>
    );
  }

  return (
    <section
      aria-labelledby="reset-heading"
      className="saas-card animate-page-enter p-6 sm:p-8"
    >
      <div className="mb-6">
        <h1 id="reset-heading" className="text-2xl font-bold tracking-tight text-white">
          Set a new password
        </h1>
        <p className="mt-1.5 text-sm text-[#94A3B8]">
          Choose a strong password for your ArthNex account.
        </p>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="mb-5 flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
          <span>{errorMsg}</span>
        </div>
      )}

      <form onSubmit={handleUpdatePassword} noValidate className="space-y-4">
        <div>
          <label
            htmlFor="reset-password"
            className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
          >
            New Password
          </label>
          <div className="relative">
            <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
            <input
              id="reset-password"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 8 characters with numbers"
              className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-11 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer rounded-lg p-1.5 text-[#94A3B8] hover:bg-white/10 hover:text-white"
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
            </button>
          </div>
          {password.length > 0 && (
            <p className="mt-1.5 text-[11px] text-[#94A3B8]">
              Strength: <span className="font-semibold text-white">{strength.label}</span>{" "}
              — {strength.feedback}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="reset-confirm"
            className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
          >
            Confirm New Password
          </label>
          <div className="relative">
            <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
            <input
              id="reset-confirm"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Re-enter your new password"
              className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="arthnex-btn-primary inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold disabled:opacity-60"
        >
          {submitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Updating password...
            </>
          ) : (
            "Update Password"
          )}
        </button>
      </form>
    </section>
  );
}

export default function ResetPasswordPage() {
  return (
    <AuthShell maxWidthClass="max-w-md">
      <Suspense
        fallback={
          <div className="saas-card flex min-h-[220px] items-center justify-center p-8">
            <Loader2 className="h-5 w-5 animate-spin text-[#A78BFA]" />
          </div>
        }
      >
        <ResetPasswordInner />
      </Suspense>
    </AuthShell>
  );
}
