"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Calendar,
  ExternalLink,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Wallet,
} from "lucide-react";
import type { ArbitrageSummary } from "@/lib/arbitrage";
import {
  buildAssistantRequestPayload,
  type AssistantHistoryTurn,
} from "@/lib/assistantRequest";
import type { AiEvidenceItem, AssistantCitation } from "@/lib/financialAssistant";
import { formatInr, formatShortDate } from "@/lib/formatters";
import { isActiveFinancialInvoice } from "@/lib/invoicePolicy";
import { computePortfolioCashSummary } from "@/lib/paymentLedger";
import { getSupabaseClient } from "@/lib/supabaseClient";
import type { Invoice, TaxRegime } from "@/lib/types";
import { SafeMarkdown } from "./SafeMarkdown";
import type { NavTab } from "./SidebarNav";

interface AssistantViewProps {
  companyId: string | null;
  companyName: string;
  asOfDate: string;
  isSandboxActive: boolean;
  invoices: Invoice[];
  summary: ArbitrageSummary;
  taxRegime: TaxRegime;
  onLaunchSandbox: () => Promise<{ companyId: string; accessToken: string }>;
  onNavigateTab: (tab: NavTab) => void;
  onExportMsme1: () => void;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  source?: string;
  executionMode?: "live_ai" | "deterministic" | "fallback" | "greeting";
  activeProvider?: "groq" | "gemini" | null;
  fallbackOccurred?: boolean;
  isSyntheticWorkspace?: boolean;
  demoSimulated?: boolean;
  citations?: AssistantCitation[];
  evidenceItems?: AiEvidenceItem[];
  suggestedQuestions?: string[];
}

const TOPIC_PROMPTS = [
  {
    label: "Invoice & PO Analysis",
    prompt: "Show all PO mismatches, discrepancies, and overdue dues",
  },
  {
    label: "Tax & Deduction Rules",
    prompt: "Which invoice should I pay first and why?",
  },
  {
    label: "MSME & MSME-1",
    prompt: "Summarize MSME-1 eligible dues and 45-day statutory deadlines",
  },
  {
    label: "Compliance & Due Dates",
    prompt: "Are there any active defect disputes or duplicates?",
  },
  {
    label: "Cash Flow & Working Capital",
    prompt: "How much confirmed paid vs total outstanding balance?",
  },
];

function renderExecutionBadge(msg: ChatMessage) {
  if (msg.executionMode === "greeting") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-200">
        Instant Reply
      </span>
    );
  }
  if (msg.demoSimulated) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
        Demo Simulation
      </span>
    );
  }
  if (msg.executionMode === "live_ai" && msg.activeProvider === "groq") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
        <ShieldCheck className="h-3 w-3" />
        Live AI · Powered by Groq
      </span>
    );
  }
  if (msg.executionMode === "live_ai" && msg.activeProvider === "gemini") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
        <ShieldCheck className="h-3 w-3" />
        Live AI · Powered by Gemini
      </span>
    );
  }
  if (msg.executionMode === "fallback" || msg.fallbackOccurred) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
        Automatic Fallback · Deterministic
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
      <ShieldCheck className="h-3 w-3" />
      {msg.source === "groq_narrative"
        ? "Powered by Groq"
        : msg.source === "gemini_narrative"
          ? "Powered by Gemini"
          : "Deterministic Response"}
    </span>
  );
}

export function AssistantView({
  companyId,
  companyName,
  asOfDate,
  isSandboxActive,
  invoices,
  summary,
  taxRegime,
  onLaunchSandbox,
  onNavigateTab,
  onExportMsme1,
}: AssistantViewProps) {
  const [question, setQuestion] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const lastWorkspaceRef = useRef<string | null>(companyId);

  // Reset conversation automatically when switching workspaces (tenant isolation)
  useEffect(() => {
    if (lastWorkspaceRef.current !== companyId) {
      lastWorkspaceRef.current = companyId;
      setMessages([]);
      setErrorMsg(null);
      setQuestion("");
    }
  }, [companyId]);

  const portfolio = computePortfolioCashSummary({
    invoices: invoices.filter(isActiveFinancialInvoice),
    asOfDate,
  });

  const resetConversation = () => {
    if (busy) return;
    setMessages([]);
    setErrorMsg(null);
    setQuestion("");
  };

  const askQuestion = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy || inFlightRef.current) return;

    inFlightRef.current = true;
    setErrorMsg(null);
    setBusy(true);

    const historySnapshot: AssistantHistoryTurn[] = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    setMessages((prev) => [...prev, { role: "user", content: trimmed }]);
    setQuestion("");

    try {
      const supabase = getSupabaseClient();
      let token = (await supabase.auth.getSession()).data.session?.access_token ?? null;
      let targetCompanyId = companyId;

      if (!token && !isSandboxActive) {
        const ctx = await onLaunchSandbox();
        token = ctx.accessToken;
        targetCompanyId = ctx.companyId;
      }

      if (!token) {
        throw new Error(
          "Sign in or launch the editable demo sandbox to query the AI Financial Copilot."
        );
      }

      const res = await fetch("/api/assistant", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(
          buildAssistantRequestPayload({
            companyId: targetCompanyId,
            question: trimmed,
            asOfDate,
            history: historySnapshot,
          })
        ),
      });

      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error ?? "Failed to query financial assistant.");
      }

      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: String(json.answer ?? ""),
          source: String(json.source ?? "deterministic"),
          executionMode:
            json.executionMode === "live_ai" ||
            json.executionMode === "fallback" ||
            json.executionMode === "greeting" ||
            json.executionMode === "deterministic"
              ? json.executionMode
              : "deterministic",
          activeProvider:
            json.activeProvider === "groq" || json.activeProvider === "gemini"
              ? json.activeProvider
              : null,
          fallbackOccurred: json.fallbackOccurred === true,
          isSyntheticWorkspace: json.isSyntheticWorkspace === true || isSandboxActive,
          demoSimulated: json.demoSimulated === true,
          citations: Array.isArray(json.citations) ? json.citations : [],
          evidenceItems: Array.isArray(json.evidenceItems) ? json.evidenceItems : [],
          suggestedQuestions: Array.isArray(json.suggestedQuestions)
            ? json.suggestedQuestions.slice(0, 4)
            : [],
        },
      ]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Could not reach AI Financial Copilot."
      );
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const lastAssistantSuggestions =
    messages.length > 0 && messages[messages.length - 1].role === "assistant"
      ? (messages[messages.length - 1].suggestedQuestions ?? [])
      : [];

  return (
    <div className="animate-page-enter space-y-5 pb-24">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white">
            <Sparkles className="h-6 w-6 text-[#A78BFA]" />
            AI Financial Copilot
          </h1>
          <p className="mt-0.5 text-sm text-[#94A3B8]">
            Workspace: <span className="font-medium text-[#E2E8F0]">{companyName}</span> •{" "}
            {isSandboxActive ? "Synthetic ledger snapshot" : "Reporting snapshot"}:{" "}
            <span className="font-mono text-[#CBD5E1]">{asOfDate}</span>
            {isSandboxActive && (
              <span className="text-xs text-[#64748B]">
                {" "}
                (today: {new Date().toISOString().slice(0, 10)})
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isSandboxActive && (
            <span className="inline-flex items-center gap-1 rounded-full border border-indigo-400/35 bg-indigo-500/15 px-3 py-1 text-xs font-semibold text-indigo-200">
              Synthetic Demo Workspace
            </span>
          )}
          <span className="inline-flex w-fit items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            Verified Financial Data
          </span>
          {messages.length > 0 && (
            <button
              type="button"
              onClick={resetConversation}
              disabled={busy}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.05] px-3 py-1 text-xs font-medium text-[#CBD5E1] transition hover:bg-white/10 hover:text-white disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Chat
            </button>
          )}
        </div>
      </div>

      {/* Topic Quick Chips */}
      <div className="flex flex-wrap gap-2">
        {TOPIC_PROMPTS.map((topic) => (
          <button
            key={topic.label}
            type="button"
            disabled={busy}
            onClick={() => void askQuestion(topic.prompt)}
            className="cursor-pointer rounded-xl border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#8B5CF6]/50 hover:bg-[#6D28D9]/20 hover:text-white disabled:opacity-50"
          >
            {topic.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Main Chat Panel */}
        <section className="saas-card flex min-h-[520px] flex-col justify-between overflow-hidden xl:col-span-8">
          <div aria-live="polite" className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
            {messages.length === 0 && (
              <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
                <div className="flex items-center gap-2.5 text-sm font-semibold text-white">
                  <Bot className="h-5 w-5 text-[#38BDF8]" />
                  Ready to analyze your live MSME ledger
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-[#94A3B8]">
                  Every financial figure is computed deterministically from your database
                  and checked against{" "}
                  {taxRegime === "ITA_1961_43BH" ? "Sec. 43B(h)" : "Sec. 37(2)(g)"} rules
                  before display. Say hi or pick a question below.
                </p>
                <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {TOPIC_PROMPTS.slice(0, 4).map((t) => (
                    <button
                      key={t.prompt}
                      type="button"
                      onClick={() => void askQuestion(t.prompt)}
                      className="cursor-pointer rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-left text-xs text-[#E2E8F0] transition hover:border-[#7C3AED]/50 hover:bg-white/[0.08]"
                    >
                      {t.prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg, idx) => (
              <div
                key={idx}
                className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[94%] rounded-2xl px-4 py-3 text-xs leading-relaxed sm:max-w-[88%] ${
                    msg.role === "user"
                      ? "bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-lg shadow-[#6D28D9]/25"
                      : "border border-white/10 bg-white/[0.04] text-[#E2E8F0]"
                  }`}
                >
                  {msg.role === "assistant" ? (
                    <SafeMarkdown content={msg.content} />
                  ) : (
                    <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                  )}

                  {msg.role === "assistant" &&
                    msg.evidenceItems &&
                    msg.evidenceItems.length > 0 && (
                      <details className="mt-3 rounded-xl border border-white/10 bg-[#080C21]/75 p-2.5 text-[11px] text-[#CBD5E1]">
                        <summary className="cursor-pointer font-semibold text-[#A78BFA]">
                          Evidence &amp; audit trail ({msg.evidenceItems.length} records)
                        </summary>
                        <div className="mt-2 overflow-x-auto">
                          <table className="min-w-full border-collapse text-left text-[10px]">
                            <thead className="border-b border-white/10 text-[#94A3B8]">
                              <tr>
                                <th className="py-1 pr-2 font-semibold">Ref</th>
                                <th className="py-1 pr-2 font-semibold">Metric</th>
                                <th className="py-1 pr-2 font-semibold">Verified</th>
                                <th className="py-1 pr-2 font-semibold">Status</th>
                                <th className="py-1 font-semibold">Method / Source</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-white/5">
                              {msg.evidenceItems.map((ev) => (
                                <tr key={ev.evidenceId}>
                                  <td className="whitespace-nowrap py-1.5 pr-2 font-mono text-white">
                                    {ev.ref}
                                  </td>
                                  <td className="py-1.5 pr-2">{ev.metricLabel}</td>
                                  <td className="tabular-nums whitespace-nowrap py-1.5 pr-2 font-medium text-white">
                                    {typeof ev.verifiedAmount === "number"
                                      ? formatInr(ev.verifiedAmount)
                                      : "Rule"}
                                  </td>
                                  <td className="whitespace-nowrap py-1.5 pr-2 text-[#CBD5E1]">
                                    {ev.status}
                                  </td>
                                  <td className="py-1.5 text-[#94A3B8]">
                                    {ev.method}
                                    {ev.assumptions ? ` • ${ev.assumptions}` : ""}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </details>
                    )}

                  {msg.role === "assistant" && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
                      {renderExecutionBadge(msg)}
                      {msg.isSyntheticWorkspace && (
                        <span className="rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-200">
                          Synthetic Demo Workspace
                        </span>
                      )}
                      {msg.citations?.slice(0, 3).map((c, ci) => (
                        <span
                          key={ci}
                          className="rounded-full border border-white/10 bg-white/[0.05] px-2 py-0.5 font-mono text-[10px] text-[#94A3B8]"
                        >
                          {c.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}

            {lastAssistantSuggestions.length > 0 && !busy && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {lastAssistantSuggestions.map((sq) => (
                  <button
                    key={sq}
                    type="button"
                    onClick={() => void askQuestion(sq)}
                    className="cursor-pointer rounded-full border border-[#8B5CF6]/35 bg-[#6D28D9]/15 px-3 py-1 text-[11px] font-medium text-[#DDD6FE] transition hover:bg-[#6D28D9]/30 hover:text-white"
                  >
                    {sq}
                  </button>
                ))}
              </div>
            )}

            {busy && (
              <div className="flex items-center gap-2 text-xs text-[#94A3B8]">
                <Sparkles className="h-4 w-4 animate-pulse text-[#A78BFA]" />
                Checking verified workspace records...
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200"
              >
                {errorMsg}
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void askQuestion(question);
            }}
            className="border-t border-white/10 bg-[#080C21]/70 p-4"
          >
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                disabled={busy}
                placeholder="Ask a financial or compliance question..."
                className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/[0.06] px-4 py-2.5 text-xs text-white placeholder-[#94A3B8] focus:border-[#7C3AED] focus:outline-none disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={busy || !question.trim()}
                aria-label="Send message"
                className="arthnex-btn-primary inline-flex shrink-0 cursor-pointer items-center justify-center rounded-xl px-4 py-2.5 text-white disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          </form>
        </section>

        {/* Right Column: Real Workspace Insights */}
        <aside className="space-y-4 xl:col-span-4">
          <div className="saas-card space-y-3 p-5">
            <h2 className="text-sm font-bold text-white">Workspace Insights</h2>
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-rose-300">
                <AlertTriangle className="h-4 w-4" />
                Overdue / Unpaid Exposure
              </div>
              <div className="tabular-nums mt-1 text-lg font-bold text-white">
                {formatInr(portfolio.totalOutstanding)}
              </div>
              <div className="text-[11px] text-[#CBD5E1]">
                {portfolio.overdueCount} overdue • Paid{" "}
                {formatInr(portfolio.totalConfirmedPaid)}
              </div>
            </div>

            <div className="rounded-xl border border-[#6366F1]/30 bg-[#6366F1]/10 p-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#A78BFA]">
                <Wallet className="h-4 w-4" />
                Tax Shield Opportunity
              </div>
              <div className="tabular-nums mt-1 text-lg font-bold text-white">
                {formatInr(summary.estimatedTaxImpactProtected)}
              </div>
              <div className="text-[11px] text-[#CBD5E1]">
                Unfunded risk: {formatInr(summary.unfundedTaxExposure)}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#38BDF8]">
                <Calendar className="h-4 w-4" />
                FY Statutory Cutoff
              </div>
              <div className="mt-1 font-mono text-sm font-bold text-white">
                {formatShortDate(summary.fyEndDate)}
              </div>
              <div className="text-[11px] text-[#94A3B8]">
                Reporting anchor: {asOfDate}
              </div>
            </div>
          </div>

          <div className="saas-card space-y-2.5 p-5">
            <h2 className="text-sm font-bold text-white">Quick Actions</h2>
            <button
              type="button"
              onClick={onExportMsme1}
              className="flex w-full cursor-pointer items-center justify-between rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-white/[0.08]"
            >
              <span>Download Form MSME-1 CSV</span>
              <ExternalLink className="h-3.5 w-3.5 text-[#A78BFA]" />
            </button>
            <button
              type="button"
              onClick={() => onNavigateTab("invoices")}
              className="flex w-full cursor-pointer items-center justify-between rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-white/[0.08]"
            >
              <span>Inspect Due Invoices</span>
              <ExternalLink className="h-3.5 w-3.5 text-[#38BDF8]" />
            </button>
            <button
              type="button"
              onClick={() => onNavigateTab("optimizer")}
              className="flex w-full cursor-pointer items-center justify-between rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-white/[0.08]"
            >
              <span>Open Tax Optimizer</span>
              <ExternalLink className="h-3.5 w-3.5 text-[#34D399]" />
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
