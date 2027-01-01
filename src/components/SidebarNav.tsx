"use client";

import {
  Bot,
  Building2,
  Calculator,
  ChevronRight,
  ClipboardCheck,
  FileCheck2,
  FileText,
  HelpCircle,
  LayoutDashboard,
  LogOut,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";

export type NavTab =
  | "dashboard"
  | "invoices"
  | "purchase_orders"
  | "vendors"
  | "optimizer"
  | "reports"
  | "assistant"
  | "help";

interface SidebarNavProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  isSandboxActive: boolean;
  sandboxBusy: boolean;
  onLaunchSandbox: () => void;
  onResetSandbox: () => void;
  onOpenLegalGuide: () => void;
  onOpenAssistant?: () => void;
  onSignOut?: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "invoices", label: "Invoices", icon: FileText },
  { id: "purchase_orders", label: "Purchase Orders", icon: ClipboardCheck },
  { id: "vendors", label: "MSME Vendors", icon: Building2 },
  { id: "optimizer", label: "Tax Optimizer", icon: Calculator },
  { id: "reports", label: "Compliance Reports", icon: FileCheck2 },
];

export function SidebarNav({
  activeTab,
  onSelectTab,
  isSandboxActive,
  sandboxBusy,
  onLaunchSandbox,
  onResetSandbox,
  onOpenLegalGuide,
  onOpenAssistant,
  onSignOut,
  mobileOpen,
  onCloseMobile,
}: SidebarNavProps) {
  const sidebarContent = (
    <div className="relative flex h-full w-56 flex-col overflow-y-auto border-r border-white/10 bg-[#080C21] px-4 py-5 text-white xl:w-60">
      {/* Subtle purple ambient glow at bottom-left */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-24 -left-24 h-64 w-64 rounded-full bg-[#7C3AED]/20 blur-3xl"
      />

      {/* Logo Row */}
      <div className="relative flex items-center justify-between px-2 pb-6">
        <button
          type="button"
          data-testid="nav-brand-home"
          aria-label="ArthNex Home"
          onClick={() => {
            onSelectTab("dashboard");
            onCloseMobile();
          }}
          className="flex cursor-pointer items-center gap-2.5 text-left"
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-[#6366F1] via-[#7C3AED] to-[#EC4899] shadow-lg shadow-[#7C3AED]/35">
            <span className="flex items-end gap-0.5">
              <span className="h-2.5 w-1 rounded-full bg-white/80" />
              <span className="h-3.5 w-1 rounded-full bg-white" />
              <span className="h-4.5 w-1 rounded-full bg-[#22D3EE]" />
            </span>
          </div>
          <div>
            <span className="block text-lg font-bold tracking-tight text-white">
              ArthNex
            </span>
            <span className="block text-[10px] font-medium text-[#94A3B8]">
              AI Financial Copilot
            </span>
          </div>
        </button>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="cursor-pointer rounded-lg p-1 text-[#94A3B8] hover:bg-white/10 hover:text-white lg:hidden"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Primary Nav */}
      <nav className="relative flex-1 space-y-1.5" aria-label="Main navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={isActive ? "page" : undefined}
              onClick={() => {
                onSelectTab(item.id);
                onCloseMobile();
              }}
              className={`flex w-full cursor-pointer items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition ${
                isActive
                  ? "bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-lg shadow-[#6D28D9]/35 ring-1 ring-white/15"
                  : "text-[#94A3B8] hover:bg-white/5 hover:text-white"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Bottom Workspace / Judge Demo Sandbox Card & Copilot / Help */}
      <div className="relative mt-6 space-y-3">
        {isSandboxActive ? (
          <div className="rounded-2xl border border-emerald-400/30 bg-emerald-500/[0.06] p-3.5 backdrop-blur">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-amber-400" />
                <span className="text-xs font-semibold text-white">
                  Judge Demo Sandbox
                </span>
              </div>
              <span
                className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]"
                title="Isolated RLS Active"
              />
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
              Synthetic data only. Your edits stay isolated inside this demo workspace.
            </p>
            <button
              type="button"
              disabled={sandboxBusy}
              onClick={onResetSandbox}
              className="mt-3 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/15 disabled:opacity-60"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {sandboxBusy ? "Resetting..." : "Reset Demo Data"}
            </button>
          </div>
        ) : (
          <div className="rounded-2xl border border-[#7C3AED]/25 bg-white/[0.04] p-3.5 backdrop-blur">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="h-4 w-4 text-[#A78BFA]" />
                <span className="text-xs font-semibold text-white">
                  Private Workspace
                </span>
              </div>
              <span
                className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]"
                title="Tenant RLS Active"
              />
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
              Isolated under your authenticated account via PostgreSQL RLS. Optional:
              explore synthetic sample data in a separate sandbox.
            </p>
            <button
              type="button"
              disabled={sandboxBusy}
              onClick={onLaunchSandbox}
              className="mt-3 w-full cursor-pointer rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/15 disabled:opacity-60"
            >
              {sandboxBusy ? "Switching..." : "Try Optional Demo Sandbox"}
            </button>
          </div>
        )}

        <button
          type="button"
          data-testid="nav-ai-copilot"
          aria-label="AI Financial Copilot"
          onClick={() => {
            if (onOpenAssistant) {
              onOpenAssistant();
            } else {
              onSelectTab("assistant");
            }
            onCloseMobile();
          }}
          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-left transition ${
            activeTab === "assistant"
              ? "bg-gradient-to-r from-[#6D28D9] to-[#2563EB] text-white shadow-lg shadow-[#6D28D9]/40 ring-1 ring-white/20"
              : "border border-[#6366F1]/35 bg-gradient-to-r from-[#4F46E5]/25 to-[#7C3AED]/20 text-white hover:border-[#8B5CF6]/60 hover:from-[#4F46E5]/35 hover:to-[#7C3AED]/30"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <Bot className="h-4 w-4 shrink-0 text-[#38BDF8]" />
            <div>
              <div className="text-xs font-semibold">AI Financial Copilot</div>
              <div className="text-[10px] text-[#CBD5E1]">Ask about dues &amp; risks</div>
            </div>
          </div>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#CBD5E1]" />
        </button>

        <button
          type="button"
          data-testid="nav-help"
          aria-label="Need Help"
          onClick={() => {
            onOpenLegalGuide();
            onCloseMobile();
          }}
          className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs transition ${
            activeTab === "help"
              ? "bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-md shadow-[#6D28D9]/30"
              : "text-[#94A3B8] hover:bg-white/5 hover:text-white"
          }`}
        >
          <HelpCircle className="h-4 w-4 shrink-0" />
          <div>
            <div className="font-medium text-white/95">Need Help?</div>
            <div className="text-[11px] text-[#94A3B8]">Open Help Guide</div>
          </div>
        </button>

        {onSignOut && (
          <button
            type="button"
            onClick={() => {
              onCloseMobile();
              onSignOut();
            }}
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-left text-xs font-medium text-[#CBD5E1] transition hover:border-rose-400/35 hover:bg-rose-500/10 hover:text-rose-200"
          >
            <LogOut className="h-4 w-4 shrink-0" />
            <span>Sign Out</span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <aside className="no-print fixed inset-y-0 left-0 z-40 hidden w-56 lg:block xl:w-60">
        {sidebarContent}
      </aside>

      {mobileOpen && (
        <div className="no-print fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-[#040714]/75 backdrop-blur-sm"
            onClick={onCloseMobile}
          />
          <div className="relative z-10 h-full">{sidebarContent}</div>
        </div>
      )}
    </>
  );
}
