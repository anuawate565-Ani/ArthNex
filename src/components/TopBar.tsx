"use client";

import { useEffect, useRef } from "react";
import { Bell, Calendar, ChevronDown, Loader2, LogOut, Menu, Search } from "lucide-react";
import { getFinancialYearForRegime } from "@/lib/financialYear";
import type { TaxRegime } from "@/lib/types";

interface TopBarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  taxRegime: TaxRegime;
  onTaxRegimeChange: (regime: TaxRegime) => void;
  alertCount: number;
  alertSending?: boolean;
  onTriggerBellAlerts: () => void;
  isSandboxActive: boolean;
  companyName: string;
  userEmail?: string | null;
  userDisplayName?: string | null;
  onSignOut?: () => void;
  onOpenMobileNav: () => void;
}

export function TopBar({
  searchQuery,
  onSearchChange,
  taxRegime,
  onTaxRegimeChange,
  alertCount,
  alertSending = false,
  onTriggerBellAlerts,
  isSandboxActive,
  companyName,
  userEmail = null,
  userDisplayName = null,
  onSignOut,
  onOpenMobileNav,
}: TopBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const initials = isSandboxActive
    ? "JS"
    : (userDisplayName || userEmail || "AN")
        .split(/[\s@._-]+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((p) => p[0]?.toUpperCase() ?? "")
        .join("") || "AN";

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <header className="no-print sticky top-0 z-30 border-b border-white/10 bg-[#080C21]/80 backdrop-blur-xl">
      <div className="flex min-h-16 flex-wrap items-center justify-between gap-2.5 px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-6 lg:px-8">
        {/* Left: Mobile Menu + Search Input */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
          <button
            type="button"
            onClick={onOpenMobileNav}
            aria-label="Open navigation menu"
            className="shrink-0 cursor-pointer rounded-xl border border-white/10 bg-white/5 p-2 text-[#94A3B8] hover:bg-white/10 hover:text-white lg:hidden"
          >
            <Menu className="h-5 w-5" />
          </button>

          <div className="relative min-w-0 w-full max-w-md">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
            <input
              ref={inputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search vendor, invoice #, PO, or Udyam..."
              className="w-full min-w-0 rounded-full border border-white/10 bg-white/[0.05] py-2 pl-10 pr-3 text-xs text-white placeholder-[#94A3B8] transition focus:border-[#7C3AED] focus:bg-white/[0.08] focus:outline-none sm:pr-16 [&::-webkit-search-cancel-button]:hidden"
            />
            <span className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#94A3B8] sm:inline-block">
              Ctrl + K
            </span>
          </div>
        </div>

        {/* Right: Regime Pill, Notification Bell, Profile */}
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          <div className="relative hidden md:block">
            <Calendar className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#A78BFA]" />
            <select
              aria-label="Select tax regime"
              value={taxRegime}
              onChange={(e) => onTaxRegimeChange(e.target.value as TaxRegime)}
              className="max-w-[220px] cursor-pointer appearance-none truncate rounded-full border border-white/15 bg-white/[0.06] py-1.5 pl-8 pr-7 text-xs font-medium text-white transition hover:bg-white/10 focus:border-[#7C3AED] focus:outline-none"
            >
              <option value="ITA_2025_37_2_G">
                {getFinancialYearForRegime("ITA_2025_37_2_G").shortLabel}
              </option>
              <option value="ITA_1961_43BH">
                {getFinancialYearForRegime("ITA_1961_43BH").shortLabel}
              </option>
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#94A3B8]" />
          </div>

          <button
            type="button"
            disabled={alertSending}
            onClick={onTriggerBellAlerts}
            aria-label="Preview deadline alerts"
            title={
              isSandboxActive
                ? "Outbound email alerts disabled in Judge Demo sandbox — click to preview eligible dues"
                : "Preview and dispatch due-date alerts via Brevo (/api/send-alerts)"
            }
            className="relative cursor-pointer rounded-full border border-white/10 bg-white/[0.05] p-2 text-[#CBD5E1] transition hover:bg-white/10 hover:text-white disabled:opacity-60"
          >
            {alertSending ? (
              <Loader2 className="h-4 w-4 animate-spin text-[#38BDF8]" />
            ) : (
              <Bell className="h-4 w-4" />
            )}
            {alertCount > 0 && (
              <span className="tabular-nums absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-gradient-to-r from-[#EC4899] to-[#EF4444] px-1 text-[10px] font-bold text-white shadow-sm shadow-[#EC4899]/50 ring-2 ring-[#080C21]">
                {alertCount}
              </span>
            )}
          </button>

          <div className="flex items-center gap-2 pl-0.5 sm:gap-2.5 sm:pl-1">
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white shadow-md ${
                isSandboxActive
                  ? "bg-gradient-to-br from-[#10B981] to-[#06B6D4] shadow-emerald-500/30"
                  : "bg-gradient-to-br from-[#6366F1] to-[#7C3AED] shadow-indigo-500/30"
              }`}
              title={userEmail ?? undefined}
            >
              {initials}
            </div>
            <div className="hidden text-left xl:block">
              <div className="text-xs font-semibold leading-tight text-white">
                {isSandboxActive ? "Judge Demo" : userDisplayName || "Workspace User"}
              </div>
              <div className="max-w-[160px] truncate text-[11px] text-[#94A3B8]">
                {isSandboxActive
                  ? companyName.replace(" (Demo)", "").replace(" (Judge Sandbox)", "")
                  : (userEmail ?? companyName)}
              </div>
            </div>
            {onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                aria-label="Sign out"
                title="Sign out"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-medium text-[#CBD5E1] transition hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Compact Tax Regime Switcher on Mobile & Small Tablet (< 768px) */}
      <div className="border-t border-white/10 bg-[#060918]/70 px-4 py-1.5 md:hidden">
        <div className="relative flex items-center">
          <Calendar className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[#A78BFA]" />
          <select
            aria-label="Select tax regime mobile"
            value={taxRegime}
            onChange={(e) => onTaxRegimeChange(e.target.value as TaxRegime)}
            className="w-full cursor-pointer appearance-none rounded-lg border border-white/10 bg-white/[0.06] py-1 pl-8 pr-7 text-xs font-medium text-white focus:border-[#7C3AED] focus:outline-none"
          >
            <option value="ITA_2025_37_2_G">
              {getFinancialYearForRegime("ITA_2025_37_2_G").shortLabel}
            </option>
            <option value="ITA_1961_43BH">
              {getFinancialYearForRegime("ITA_1961_43BH").shortLabel}
            </option>
          </select>
          <ChevronDown className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[#94A3B8]" />
        </div>
      </div>
    </header>
  );
}
