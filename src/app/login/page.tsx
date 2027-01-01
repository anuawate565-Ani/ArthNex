"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { AuthShell } from "@/components/AuthShell";
import { mapAuthErrorMessage, validateLoginInput } from "@/lib/authConfig";
import {
  getRememberSessionPreference,
  getSupabaseClient,
  setRememberSessionPreference,
  setTabEphemeralSessionMode,
} from "@/lib/supabaseClient";

export default function LoginPage() {
  const router = useRouter();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberSession, setRememberSession] = useState(true);
  const [checkingSession, setCheckingSession] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [demoSubmitting, setDemoSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [demoErrorMsg, setDemoErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setRememberSession(getRememberSessionPreference());
    let active = true;
    (async () => {
      try {
        const supabase = getSupabaseClient();
        const { data } = await supabase.auth.getSession();
        if (active && data.session && data.session.user.is_anonymous === false) {
          router.replace("/");
          return;
        }
      } catch {
        // stay on login page when Supabase env is missing or session unavailable
      } finally {
        if (active) setCheckingSession(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [router]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setDemoErrorMsg(null);

    const validationError = validateLoginInput({ email, password });
    if (validationError) {
      setErrorMsg(validationError);
      return;
    }

    setSubmitting(true);
    try {
      setTabEphemeralSessionMode(false);
      setRememberSessionPreference(rememberSession);
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });

      if (error || !data.session) {
        setErrorMsg(mapAuthErrorMessage(error, "Invalid email or password."));
        return;
      }

      router.replace("/");
    } catch (err) {
      setErrorMsg(mapAuthErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * AUD-H-01: Per-visitor anonymous Supabase Auth Judge Demo session.
   * - Zero shared demo passwords in client bundles or docs.
   * - Every visitor receives their own unique anonymous Auth UID and isolated
   *   `is_sandbox = true` company workspace via `seed_judge_sandbox()`.
   * - Outbound Brevo email alerts & live LLM spend are blocked server-side;
   *   AI extraction & Copilot run in clearly labeled deterministic Demo Simulation mode.
   */
  const handleStartIsolatedDemo = async () => {
    setErrorMsg(null);
    setDemoErrorMsg(null);
    setDemoSubmitting(true);

    try {
      // R3-M-02: Isolate per-visitor demo sessions strictly to this tab's sessionStorage.
      // NEVER call setRememberSessionPreference(false), which writes to shared localStorage
      // and demotes persistent registered sessions open in other tabs.
      setTabEphemeralSessionMode(true);
      const supabase = getSupabaseClient();

      // Always create or reuse a strictly isolated anonymous session
      const { data: existing } = await supabase.auth.getSession();
      let session = existing.session;
      if (session && session.user.is_anonymous !== true) {
        await supabase.auth.signOut().catch(() => {});
        session = null;
      }

      if (!session) {
        const { data: anonData, error: anonErr } =
          await supabase.auth.signInAnonymously();
        if (anonErr || !anonData.session) {
          setDemoErrorMsg(
            mapAuthErrorMessage(
              anonErr,
              "Unable to start an isolated demo session. Confirm Anonymous Sign-Ins are enabled in Supabase Auth."
            )
          );
          return;
        }
        session = anonData.session;
      }

      const { error: rpcErr } = await supabase.rpc("seed_judge_sandbox");
      if (rpcErr) {
        await supabase.auth.signOut().catch(() => {});
        setDemoErrorMsg(
          "Signed into a temporary demo session, but failed to initialize your isolated sandbox workspace."
        );
        return;
      }

      router.replace("/");
    } catch (err) {
      setDemoErrorMsg(mapAuthErrorMessage(err));
    } finally {
      setDemoSubmitting(false);
    }
  };

  if (checkingSession) {
    return (
      <AuthShell>
        <div className="flex min-h-[360px] items-center justify-center">
          <div className="inline-flex items-center gap-2.5 rounded-2xl border border-white/10 bg-white/[0.04] px-5 py-3 text-sm text-[#CBD5E1]">
            <Loader2 className="h-4 w-4 animate-spin text-[#A78BFA]" />
            Checking session...
          </div>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell maxWidthClass="max-w-5xl">
      <div className="animate-page-enter grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch">
        {/* Left: Standard Registered Account Sign In */}
        <section
          aria-labelledby="login-heading"
          className="saas-card flex flex-col justify-between p-6 sm:p-8 lg:col-span-7"
        >
          <div>
            <div className="mb-6">
              <h1
                id="login-heading"
                className="text-2xl font-bold tracking-tight text-white sm:text-3xl"
              >
                Sign in to ArthNex
              </h1>
              <p className="mt-1.5 text-sm text-[#94A3B8]">
                Access your tenant-isolated MSME payables ledger, PO matching, and tax
                optimizer.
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

            <form onSubmit={handleLogin} noValidate className="space-y-4">
              <div>
                <label
                  htmlFor="login-email"
                  className="mb-1.5 block text-xs font-semibold text-[#CBD5E1]"
                >
                  Work Email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
                  <input
                    id="login-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@company.in"
                    className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-4 text-sm text-white placeholder-[#64748B] transition focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="login-password"
                    className="block text-xs font-semibold text-[#CBD5E1]"
                  >
                    Password
                  </label>
                  <Link
                    href="/forgot-password"
                    className="text-xs font-medium text-[#A78BFA] transition hover:text-[#C4B5FD]"
                  >
                    Forgot password?
                  </Link>
                </div>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
                  <input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full rounded-xl border border-white/15 bg-white/[0.05] py-2.5 pl-10 pr-11 text-sm text-white placeholder-[#64748B] transition focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer rounded-lg p-1.5 text-[#94A3B8] transition hover:bg-white/10 hover:text-white"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between pt-0.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#CBD5E1]">
                  <input
                    type="checkbox"
                    checked={rememberSession}
                    onChange={(e) => setRememberSession(e.target.checked)}
                    className="h-4 w-4 rounded border-white/20 bg-white/10 accent-[#7C3AED]"
                  />
                  Remember session on this device
                </label>
              </div>

              <button
                type="submit"
                disabled={submitting || demoSubmitting}
                className="arthnex-btn-primary mt-2 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Signing in...
                  </>
                ) : (
                  <>
                    Sign In
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>
            </form>
          </div>

          <div className="mt-8 border-t border-white/10 pt-5 text-center text-xs text-[#94A3B8]">
            New to ArthNex?{" "}
            <Link
              href="/signup"
              className="font-semibold text-[#A78BFA] transition hover:text-[#C4B5FD]"
            >
              Create Account
            </Link>
          </div>
        </section>

        {/* Right: Per-Visitor Isolated Anonymous Judge Demo Panel (No Shared Password) */}
        <aside
          aria-labelledby="judge-demo-heading"
          className="saas-card flex flex-col justify-between border border-emerald-400/30 bg-gradient-to-br from-[#0F1B3A]/90 via-[#0D1530]/95 to-[#091A2B]/90 p-6 sm:p-8 lg:col-span-5"
        >
          <div className="space-y-4">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                <Sparkles className="h-3 w-3" />
                Hackathon Evaluator Access
              </div>
              <h2
                id="judge-demo-heading"
                className="mt-2.5 text-xl font-bold tracking-tight text-white"
              >
                Judge Demo Access
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#CBD5E1]">
                Launch a private, per-visitor anonymous sandbox backed by real Supabase
                Auth and PostgreSQL RLS. No shared credentials or signup required.
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <span className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-[#E2E8F0]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                Synthetic Data Only
              </span>
              <span className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-[#E2E8F0]">
                Isolated Demo Environment
              </span>
            </div>

            {demoErrorMsg && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-2.5 text-xs text-amber-200"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <span>{demoErrorMsg}</span>
              </div>
            )}

            <div className="space-y-2.5 rounded-2xl border border-white/10 bg-[#060918]/70 p-4 text-xs text-[#CBD5E1]">
              <div className="font-semibold text-white">What you get in Demo Mode</div>
              <ul className="space-y-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
                <li>• Unique anonymous Supabase Auth UID per browser session.</li>
                <li>• Dedicated isolated synthetic workspace (zero shared data).</li>
                <li>• No shared password exposed in client bundles or docs.</li>
                <li>
                  • Demo simulation for AI extraction &amp; Copilot (no live LLM calls).
                </li>
                <li>• Outbound Brevo email alerts blocked for all sandbox workspaces.</li>
                <li>• Production workspaces strictly inaccessible from demo sessions.</li>
              </ul>
            </div>
          </div>

          <div className="mt-5 space-y-3">
            <button
              type="button"
              disabled={demoSubmitting || submitting}
              onClick={() => void handleStartIsolatedDemo()}
              className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-emerald-900/40 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-55"
            >
              {demoSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Starting isolated sandbox...
                </>
              ) : (
                <>
                  Launch Isolated Demo
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>

            <p className="text-center text-[11px] text-[#94A3B8]">
              Safe &quot;Reset Demo Data&quot; available inside your sandbox at any time.
            </p>
          </div>
        </aside>
      </div>
    </AuthShell>
  );
}
