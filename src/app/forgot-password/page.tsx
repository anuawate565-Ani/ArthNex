"use client";

import Link from "next/link";
import { useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Mail,
  Send,
} from "lucide-react";
import { AuthShell } from "@/components/AuthShell";
import { mapAuthErrorMessage, validateEmailFormat } from "@/lib/authConfig";
import { getSupabaseClient } from "@/lib/supabaseClient";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const handleRequestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const emailErr = validateEmailFormat(email);
    if (emailErr) {
      setErrorMsg(emailErr);
      return;
    }

    setSubmitting(true);
    try {
      const supabase = getSupabaseClient();
      const redirectTo =
        typeof window !== "undefined"
          ? `${window.location.origin}/reset-password`
          : undefined;
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo,
      });

      if (error) {
        setErrorMsg(
          mapAuthErrorMessage(
            error,
            "Unable to send password reset email. Verify Supabase Auth SMTP settings and try again."
          )
        );
        return;
      }

      setSent(true);
    } catch (err) {
      setErrorMsg(mapAuthErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell maxWidthClass="max-w-md">
      <section
        aria-labelledby="forgot-heading"
        className="saas-card animate-page-enter p-6 sm:p-8"
      >
        {sent ? (
          <div className="space-y-4 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
              <CheckCircle2 className="h-6 w-6" />
            </div>
            <h1 id="forgot-heading" className="text-xl font-bold text-white">
              Recovery link requested
            </h1>
            <p className="text-xs leading-relaxed text-[#CBD5E1]">
              Supabase Auth accepted the password recovery request for{" "}
              <strong className="text-white">{email.trim()}</strong>. If an account exists
              for that email, follow the link in your inbox to set a new password.
            </p>
            <Link
              href="/login"
              className="arthnex-btn-primary inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold"
            >
              Back to Sign In
            </Link>
          </div>
        ) : (
          <>
            <div className="mb-6">
              <h1
                id="forgot-heading"
                className="text-2xl font-bold tracking-tight text-white"
              >
                Reset your password
              </h1>
              <p className="mt-1.5 text-sm text-[#94A3B8]">
                Enter the email associated with your ArthNex account and we&apos;ll send a
                password recovery link.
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

            <form onSubmit={handleRequestReset} noValidate className="space-y-4">
              <div>
                <label
                  htmlFor="forgot-email"
                  className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
                >
                  Work Email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
                  <input
                    id="forgot-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@company.in"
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
                    Sending link...
                  </>
                ) : (
                  <>
                    <Send className="h-4 w-4" />
                    Send Reset Link
                  </>
                )}
              </button>
            </form>

            <div className="mt-6 border-t border-white/10 pt-5 text-center">
              <Link
                href="/login"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#A78BFA] hover:text-[#C4B5FD]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Back to Sign In
              </Link>
            </div>
          </>
        )}
      </section>
    </AuthShell>
  );
}
