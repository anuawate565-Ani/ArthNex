"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  User,
} from "lucide-react";
import { AuthShell } from "@/components/AuthShell";
import {
  mapAuthErrorMessage,
  validatePasswordStrength,
  validateSignupInput,
} from "@/lib/authConfig";
import { getSupabaseClient, setTabEphemeralSessionMode } from "@/lib/supabaseClient";

export default function SignupPage() {
  const router = useRouter();

  const [fullName, setFullName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emailConfirmSent, setEmailConfirmSent] = useState(false);

  const strength = validatePasswordStrength(password);

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const validationError = validateSignupInput({
      fullName,
      companyName,
      email,
      password,
      confirmPassword,
    });
    if (validationError) {
      setErrorMsg(validationError);
      return;
    }

    setSubmitting(true);
    try {
      setTabEphemeralSessionMode(false);
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: {
            full_name: fullName.trim(),
            company_name: companyName.trim(),
          },
          emailRedirectTo:
            typeof window !== "undefined" ? `${window.location.origin}/login` : undefined,
        },
      });

      if (error) {
        setErrorMsg(mapAuthErrorMessage(error));
        return;
      }

      // Supabase returns empty identities when email already exists and confirmations are enabled
      if (
        data.user &&
        Array.isArray(data.user.identities) &&
        data.user.identities.length === 0
      ) {
        setErrorMsg(
          "An account with this email already exists. Try signing in or resetting your password."
        );
        return;
      }

      // Email confirmation enabled: session is null until user clicks confirmation link
      if (!data.session) {
        setEmailConfirmSent(true);
        return;
      }

      // Immediate session: provision isolated company workspace via SECURITY DEFINER RPC
      const { error: wsError } = await supabase.rpc("provision_user_workspace", {
        p_company_name: companyName.trim(),
      });

      if (wsError) {
        setErrorMsg(
          "Your account was created, but workspace provisioning failed. Sign in again to retry workspace setup, or ensure migrations 016–017 are applied."
        );
        return;
      }

      router.replace("/");
    } catch (err) {
      setErrorMsg(mapAuthErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (emailConfirmSent) {
    return (
      <AuthShell maxWidthClass="max-w-md">
        <div className="saas-card animate-page-enter space-y-4 p-7 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
            <CheckCircle2 className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold text-white">Verify your email</h1>
          <p className="text-xs leading-relaxed text-[#CBD5E1]">
            We sent a confirmation link to{" "}
            <strong className="text-white">{email.trim()}</strong>. Click the link in your
            inbox to activate your account; your isolated workspace{" "}
            <strong className="text-white">{companyName.trim()}</strong> will be
            provisioned automatically on first sign-in.
          </p>
          <Link
            href="/login"
            className="arthnex-btn-primary inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold"
          >
            Return to Sign In
          </Link>
        </div>
      </AuthShell>
    );
  }

  const strengthColor =
    strength.score >= 4
      ? "bg-emerald-400"
      : strength.score === 3
        ? "bg-cyan-400"
        : strength.score === 2
          ? "bg-amber-400"
          : "bg-rose-400";

  return (
    <AuthShell maxWidthClass="max-w-lg">
      <section
        aria-labelledby="signup-heading"
        className="saas-card animate-page-enter p-6 sm:p-8"
      >
        <div className="mb-6">
          <h1
            id="signup-heading"
            className="text-2xl font-bold tracking-tight text-white"
          >
            Create your ArthNex workspace
          </h1>
          <p className="mt-1.5 text-sm text-[#94A3B8]">
            Set up a private, RLS-isolated company workspace for your MSME payables.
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

        <form onSubmit={handleSignup} noValidate className="space-y-4">
          <div>
            <label
              htmlFor="signup-name"
              className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
            >
              Full Name
            </label>
            <div className="relative">
              <User className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                id="signup-name"
                type="text"
                autoComplete="name"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Priya Deshmukh"
                className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="signup-company"
              className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
            >
              Company / Workspace
            </label>
            <div className="relative">
              <Building2 className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                id="signup-company"
                type="text"
                autoComplete="organization"
                required
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="Sahyadri Engineering"
                className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="signup-email"
              className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
            >
              Work Email
            </label>
            <div className="relative">
              <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                id="signup-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="finance@yourcompany.in"
                className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="signup-password"
              className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
            >
              Password
            </label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                id="signup-password"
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
              <div className="mt-2 space-y-1">
                <div className="flex gap-1">
                  {[1, 2, 3, 4].map((seg) => (
                    <span
                      key={seg}
                      className={`h-1.5 flex-1 rounded-full transition ${
                        strength.score >= seg ? strengthColor : "bg-white/10"
                      }`}
                    />
                  ))}
                </div>
                <p className="text-[11px] text-[#94A3B8]">
                  Strength:{" "}
                  <span className="font-semibold text-white">{strength.label}</span> —{" "}
                  {strength.feedback}
                </p>
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="signup-confirm-password"
              className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
            >
              Confirm Password
            </label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                id="signup-confirm-password"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter your password"
                className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="arthnex-btn-primary mt-2 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold disabled:opacity-60"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Creating workspace...
              </>
            ) : (
              <>
                Create Account
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>

        <div className="mt-6 border-t border-white/10 pt-5 text-center text-xs text-[#94A3B8]">
          Already have an account?{" "}
          <Link
            href="/login"
            className="font-semibold text-[#A78BFA] transition hover:text-[#C4B5FD]"
          >
            Sign In
          </Link>
        </div>
      </section>
    </AuthShell>
  );
}
