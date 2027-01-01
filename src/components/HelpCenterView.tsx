"use client";

import { useState } from "react";
import {
  Activity,
  ArrowRight,
  BookOpen,
  Bot,
  Building2,
  Calculator,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  FileCheck2,
  FileText,
  HelpCircle,
  Search,
  Sparkles,
} from "lucide-react";
import type { NavTab } from "./SidebarNav";

interface HelpCenterViewProps {
  isWorkspaceLoaded: boolean;
  isSandboxActive: boolean;
  workspaceMode?: "sandbox" | "production" | "demo";
  onNavigateTab: (tab: NavTab) => void;
  onOpenAssistant: () => void;
  onOpenAddInvoice: () => void;
}

const TOPICS: Array<{
  id: string;
  title: string;
  desc: string;
  tab: NavTab;
  icon: typeof BookOpen;
  accent: string;
}> = [
  {
    id: "getting-started",
    title: "Getting Started",
    desc: "Explore the demo ledger or launch your isolated Judge Sandbox.",
    tab: "dashboard",
    icon: Sparkles,
    accent: "text-[#A78BFA] bg-[#6D28D9]/20 border-[#8B5CF6]/30",
  },
  {
    id: "invoices",
    title: "Invoices",
    desc: "Upload PDF/TXT bills, extract fields, and settle payments.",
    tab: "invoices",
    icon: FileText,
    accent: "text-[#38BDF8] bg-[#0284C7]/20 border-[#38BDF8]/30",
  },
  {
    id: "purchase-orders",
    title: "Purchase Orders",
    desc: "Create POs and run deterministic 3-way matching.",
    tab: "purchase_orders",
    icon: ClipboardCheck,
    accent: "text-emerald-300 bg-emerald-500/15 border-emerald-400/30",
  },
  {
    id: "vendors",
    title: "MSME Vendors",
    desc: "Check Udyam format, Micro/Small tier, and eligibility status.",
    tab: "vendors",
    icon: Building2,
    accent: "text-amber-300 bg-amber-500/15 border-amber-400/30",
  },
  {
    id: "optimizer",
    title: "Tax Optimizer",
    desc: "Simulate cash budgets and Sec. 37(2)(g) / 43B(h) impact.",
    tab: "optimizer",
    icon: Calculator,
    accent: "text-pink-300 bg-pink-500/15 border-pink-400/30",
  },
  {
    id: "reports",
    title: "Compliance & MSME-1",
    desc: "Preview Form MSME-1 buckets and download sanitized CSV exports.",
    tab: "reports",
    icon: FileCheck2,
    accent: "text-indigo-300 bg-indigo-500/15 border-indigo-400/30",
  },
];

const GUIDES = [
  {
    id: "g1",
    duration: "5 min",
    title: "Upload & Process an Invoice",
    summary: "From PDF/TXT upload to rule-verified extraction and ledger persistence.",
    actionLabel: "Open Add Invoice",
    action: "add_invoice" as const,
  },
  {
    id: "g2",
    duration: "4 min",
    title: "3-Way Match (PO – Receipt – Invoice)",
    summary: "Detect quantity, unit-rate, and credit-term variances deterministically.",
    actionLabel: "Go to Purchase Orders",
    action: "purchase_orders" as const,
  },
  {
    id: "g3",
    duration: "6 min",
    title: "Prepare MCA Form MSME-1",
    summary: "Classify S.O. 2751(E) aging buckets and export working papers.",
    actionLabel: "Open Compliance Reports",
    action: "reports" as const,
  },
];

const FAQS = [
  {
    q: "How do I prepare Form MSME-1 in ArthNex?",
    a: "Open Compliance Reports to preview all Micro and Small Manufacturing/Service invoices grouped into S.O. 2751(E) aging buckets, then download the formula-injection-sanitized Draft CSV.",
  },
  {
    q: "How is tax saving calculated in the Tax Optimizer?",
    a: "ArthNex runs a deterministic 0/1 Knapsack optimization over eligible pre-March 31 MSME payables within your available cash budget, preserving current-year deductions under Sec. 37(2)(g) / Sec. 43B(h) while flagging Sec. 16 compound interest exposure.",
  },
  {
    q: "What is the 3-Way Match and why is it important?",
    a: "3-Way Match compares invoice totals, line-item quantities, unit rates, and credit terms against the linked Purchase Order so discrepancies are caught before settlement.",
  },
  {
    q: "How do Sec. 2(b) quality disputes pause the 45-day clock?",
    a: "Under MSMED Act Sec. 2(b), a written defect objection raised within 15 days of physical delivery pauses deemed acceptance until resolved. Objections raised on Day 16+ do not pause the statutory deadline.",
  },
];

export function HelpCenterView({
  isWorkspaceLoaded,
  isSandboxActive,
  workspaceMode,
  onNavigateTab,
  onOpenAssistant,
  onOpenAddInvoice,
}: HelpCenterViewProps) {
  const effectiveMode = workspaceMode ?? (isSandboxActive ? "sandbox" : "demo");
  const [query, setQuery] = useState("");
  const [openFaqIdx, setOpenFaqIdx] = useState<number | null>(0);

  const qLower = query.trim().toLowerCase();
  const visibleGuides = GUIDES.filter(
    (g) =>
      !qLower ||
      g.title.toLowerCase().includes(qLower) ||
      g.summary.toLowerCase().includes(qLower)
  );
  const visibleFaqs = FAQS.filter(
    (f) =>
      !qLower || f.q.toLowerCase().includes(qLower) || f.a.toLowerCase().includes(qLower)
  );

  return (
    <div className="animate-page-enter space-y-5">
      <div>
        <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white">
          <HelpCircle className="h-6 w-6 text-[#A78BFA]" />
          Need Help?
        </h1>
        <p className="mt-0.5 text-sm text-[#94A3B8]">
          Quick answers, step-by-step guides, and statutory workflow help for ArthNex.
        </p>
      </div>

      {/* Help Search */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search help articles, guides, or FAQs (e.g., MSME-1, 3-Way Match, Sec. 43B)..."
          className="w-full rounded-2xl border border-[#8B5CF6]/35 bg-white/[0.05] py-3 pl-11 pr-4 text-xs text-white placeholder-[#94A3B8] backdrop-blur focus:border-[#A855F7] focus:outline-none"
        />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        <div className="space-y-5 xl:col-span-8">
          {/* Browse by Topic */}
          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-white">Browse by Topic</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {TOPICS.map((topic) => {
                const Icon = topic.icon;
                return (
                  <button
                    key={topic.id}
                    type="button"
                    onClick={() => onNavigateTab(topic.tab)}
                    className="saas-card saas-card-interactive flex cursor-pointer flex-col justify-between p-4 text-left"
                  >
                    <div>
                      <span
                        className={`inline-flex h-9 w-9 items-center justify-center rounded-xl border ${topic.accent}`}
                      >
                        <Icon className="h-4 w-4" />
                      </span>
                      <div className="mt-3 text-xs font-bold text-white">
                        {topic.title}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[#94A3B8]">
                        {topic.desc}
                      </p>
                    </div>
                    <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-[#A78BFA]">
                      Open section
                      <ArrowRight className="h-3 w-3" />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Popular Guides */}
          <section className="saas-card p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <BookOpen className="h-4 w-4 text-[#A78BFA]" />
                Popular Guides
              </h2>
            </div>
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              {visibleGuides.map((guide) => (
                <div
                  key={guide.id}
                  className="flex flex-col justify-between rounded-2xl border border-white/10 bg-white/[0.03] p-4"
                >
                  <div>
                    <span className="inline-block rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-semibold text-[#CBD5E1]">
                      {guide.duration}
                    </span>
                    <div className="mt-2.5 text-xs font-bold text-white">
                      {guide.title}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[#94A3B8]">
                      {guide.summary}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (guide.action === "add_invoice") {
                        onOpenAddInvoice();
                      } else {
                        onNavigateTab(guide.action);
                      }
                    }}
                    className="mt-3 inline-flex cursor-pointer items-center gap-1 text-[11px] font-semibold text-[#38BDF8] hover:underline"
                  >
                    {guide.actionLabel} →
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* FAQs */}
          <section className="saas-card p-5">
            <h2 className="text-sm font-semibold text-white">
              Frequently Asked Questions
            </h2>
            <div className="mt-3 space-y-2">
              {visibleFaqs.length === 0 ? (
                <div className="py-4 text-xs text-[#94A3B8]">
                  No FAQ articles match &ldquo;{query}&rdquo;.
                </div>
              ) : (
                visibleFaqs.map((faq, idx) => {
                  const isOpen = openFaqIdx === idx;
                  return (
                    <div
                      key={faq.q}
                      className="rounded-xl border border-white/10 bg-white/[0.03]"
                    >
                      <button
                        type="button"
                        onClick={() => setOpenFaqIdx(isOpen ? null : idx)}
                        className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left text-xs font-semibold text-white"
                      >
                        <span>{faq.q}</span>
                        <ChevronDown
                          className={`h-4 w-4 shrink-0 text-[#94A3B8] transition-transform ${
                            isOpen ? "rotate-180 text-[#A78BFA]" : ""
                          }`}
                        />
                      </button>
                      {isOpen && (
                        <div className="border-t border-white/10 px-4 py-3 text-xs leading-relaxed text-[#CBD5E1]">
                          {faq.a}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Right Sidebar: AI Help Assistant + System Status */}
        <aside className="space-y-4 xl:col-span-4">
          <div className="rounded-2xl border border-[#8B5CF6]/40 bg-gradient-to-br from-[#4F46E5]/30 via-[#6D28D9]/25 to-[#0D132B]/90 p-5">
            <div className="flex items-center gap-2 text-sm font-bold text-white">
              <Bot className="h-5 w-5 text-[#38BDF8]" />
              AI Financial Copilot
            </div>
            <p className="mt-2 text-xs leading-relaxed text-[#CBD5E1]">
              Ask questions in natural language about your invoices, due dates, PO
              mismatches, and statutory rules — verified against your live workspace.
            </p>
            <button
              type="button"
              onClick={onOpenAssistant}
              className="arthnex-btn-primary mt-4 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold"
            >
              Chat with Financial Copilot
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="saas-card p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Activity className="h-4 w-4 text-emerald-400" />
                Workspace Status
              </h2>
              <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                {isWorkspaceLoaded ? "Connected" : "Checking"}
              </span>
            </div>
            <div className="mt-3 space-y-2 text-xs">
              {[
                {
                  label: "Supabase Ledger",
                  status: isWorkspaceLoaded ? "Connected" : "Checking",
                  ok: isWorkspaceLoaded,
                },
                {
                  label: "Session Mode",
                  val:
                    effectiveMode === "sandbox"
                      ? "Isolated Sandbox"
                      : effectiveMode === "production"
                        ? "Private Registered Workspace"
                        : "Read-Only Demo",
                },
                {
                  label: "Arbitrage Engine",
                  val: "Client-side Engine",
                },
                {
                  label: "Form MSME-1 CSV",
                  val: "Draft Export Generator",
                },
              ].map((row) => (
                <div
                  key={row.label}
                  className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2"
                >
                  <span className="text-[#CBD5E1]">{row.label}</span>
                  {"val" in row && row.val ? (
                    <span className="font-medium text-[#A78BFA]">{row.val}</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 font-semibold text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {row.status}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
