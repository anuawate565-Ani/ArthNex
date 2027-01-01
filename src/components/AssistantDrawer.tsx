"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, RotateCcw, Send, ShieldCheck, Sparkles, X } from "lucide-react";
import {
  buildAssistantRequestPayload,
  type AssistantHistoryTurn,
} from "@/lib/assistantRequest";
import type { AiEvidenceItem, AssistantCitation } from "@/lib/financialAssistant";
import { formatInr } from "@/lib/formatters";
import { getSupabaseClient } from "@/lib/supabaseClient";
import { SafeMarkdown } from "./SafeMarkdown";

interface AssistantDrawerProps {
  isOpen: boolean;
  companyId: string | null;
  companyName: string;
  asOfDate: string;
  isSandboxActive: boolean;
  onLaunchSandbox: () => Promise<{ companyId: string; accessToken: string }>;
  onClose: () => void;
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

const SUGGESTED_QUESTIONS = [
  "Which invoice should I pay first and why?",
  "Show all PO mismatches, discrepancies, and overdue dues",
  "How much confirmed paid vs total outstanding balance?",
  "Are there any active defect disputes or duplicates?",
];

export function AssistantDrawer({
  isOpen,
  companyId,
  companyName,
  asOfDate,
  isSandboxActive,
  onLaunchSandbox,
  onClose,
}: AssistantDrawerProps) {
  const [question, setQuestion] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const lastWorkspaceRef = useRef<string | null>(companyId);

  useEffect(() => {
    if (lastWorkspaceRef.current !== companyId) {
      lastWorkspaceRef.current = companyId;
      setMessages([]);
      setErrorMsg(null);
      setQuestion("");
    }
  }, [companyId]);

  if (!isOpen) return null;

  const resetChat = () => {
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
          "Sign in or launch the editable demo sandbox to query the AI Financial Assistant."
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
            ? json.suggestedQuestions.slice(0, 3)
            : [],
        },
      ]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not reach AI Assistant.");
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="ArthaNex AI Financial Assistant"
      className="fixed inset-0 z-50 flex justify-end bg-[#040714]/75 backdrop-blur-sm"
    >
      <div className="flex h-full w-full max-w-lg flex-col border-l border-white/10 bg-[#080C21] text-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#6D28D9]/25 text-[#38BDF8] ring-1 ring-[#8B5CF6]/40">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">ArthaNex Financial Copilot</h3>
              <p className="text-[11px] text-[#94A3B8]">
                {companyName} • {isSandboxActive ? "Synthetic snapshot" : "As of"}{" "}
                {asOfDate}
                {isSandboxActive
                  ? ` (today ${new Date().toISOString().slice(0, 10)})`
                  : ""}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={resetChat}
                disabled={busy}
                aria-label="Reset conversation"
                className="cursor-pointer rounded-xl p-1.5 text-[#94A3B8] hover:bg-white/10 hover:text-white disabled:opacity-50"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close AI Financial Assistant"
              className="cursor-pointer rounded-xl p-1.5 text-[#94A3B8] hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="border-b border-white/10 bg-white/[0.03] px-5 py-2.5 text-[11px] text-[#CBD5E1]">
          <span className="inline-flex items-center gap-1 font-semibold text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            Verified Financial Data:
          </span>{" "}
          Grounded strictly in your workspace&apos;s invoices, POs, payments, and Sec.
          15/43B(h) math.
        </div>

        <div aria-live="polite" className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {messages.length === 0 && (
            <div className="space-y-3">
              <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 text-xs text-[#CBD5E1]">
                Ask about settlement priorities, cash exposure, PO mismatches, duplicates,
                vendor balances, or active defect objections.
              </div>
              <div className="space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-[#94A3B8]">
                  Quick Financial Questions
                </div>
                {SUGGESTED_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={busy}
                    onClick={() => void askQuestion(q)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-left text-xs font-medium text-white transition hover:border-[#8B5CF6]/50 hover:bg-[#6D28D9]/20"
                  >
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#A78BFA]" />
                    <span>{q}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((m, idx) => (
            <div
              key={idx}
              className={`rounded-2xl px-4 py-3 text-xs leading-relaxed ${
                m.role === "user"
                  ? "ml-8 bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-lg shadow-[#6D28D9]/25"
                  : "mr-4 border border-white/10 bg-white/[0.04] text-[#E2E8F0]"
              }`}
            >
              {m.role === "assistant" ? (
                <SafeMarkdown content={m.content} />
              ) : (
                <div className="whitespace-pre-wrap break-words">{m.content}</div>
              )}
              {m.role === "assistant" &&
                m.evidenceItems &&
                m.evidenceItems.length > 0 && (
                  <details className="mt-2.5 rounded-xl border border-white/10 bg-[#060918]/70 px-3 py-2 text-[11px]">
                    <summary className="cursor-pointer font-semibold text-[#A78BFA]">
                      Evidence &amp; audit trail ({m.evidenceItems.length})
                    </summary>
                    <ul className="mt-2 space-y-1.5 text-[10px] text-[#CBD5E1]">
                      {m.evidenceItems.map((ev) => (
                        <li
                          key={ev.evidenceId}
                          className="rounded-lg border border-white/5 bg-white/[0.02] px-2 py-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-white">
                              {ev.ref}
                            </span>
                            <span className="tabular-nums text-emerald-300">
                              {typeof ev.verifiedAmount === "number"
                                ? formatInr(ev.verifiedAmount)
                                : ev.status}
                            </span>
                          </div>
                          <div className="text-[#94A3B8]">
                            {ev.metricLabel} • {ev.method}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              {m.role === "assistant" && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
                  {m.demoSimulated ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                      Demo Simulation
                    </span>
                  ) : m.executionMode === "greeting" ? (
                    <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-200">
                      Instant Reply
                    </span>
                  ) : m.executionMode === "live_ai" && m.activeProvider === "groq" ? (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      Powered by Groq
                    </span>
                  ) : m.executionMode === "live_ai" && m.activeProvider === "gemini" ? (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      Powered by Gemini
                    </span>
                  ) : m.executionMode === "fallback" || m.fallbackOccurred ? (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                      Automatic Fallback
                    </span>
                  ) : (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      Deterministic Response
                    </span>
                  )}
                  {m.isSyntheticWorkspace && (
                    <span className="rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] text-indigo-200">
                      Synthetic Demo Workspace
                    </span>
                  )}
                  {m.citations?.slice(0, 2).map((c, cIdx) => (
                    <span
                      key={cIdx}
                      className="rounded-full border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] text-[#94A3B8]"
                    >
                      {c.label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}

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
          className="border-t border-white/10 bg-[#060918]/60 p-4"
        >
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Ask a question about invoices, POs, or cash..."
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              disabled={busy}
              className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/[0.06] px-3.5 py-2.5 text-xs text-white placeholder-[#94A3B8] focus:border-[#7C3AED] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || !question.trim()}
              className="arthnex-btn-primary inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-semibold disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {busy ? "..." : "Ask"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
