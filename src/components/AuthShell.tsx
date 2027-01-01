"use client";

import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";

interface AuthShellProps {
  children: ReactNode;
  maxWidthClass?: string;
}

export function ArthNexLogoMark() {
  return (
    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#6366F1] via-[#7C3AED] to-[#EC4899] shadow-lg shadow-[#7C3AED]/35">
      <span className="flex items-end gap-0.5" aria-hidden="true">
        <span className="h-2.5 w-1 rounded-full bg-white/80" />
        <span className="h-3.5 w-1 rounded-full bg-white" />
        <span className="h-4.5 w-1 rounded-full bg-[#22D3EE]" />
      </span>
    </div>
  );
}

export function AuthShell({ children, maxWidthClass = "max-w-5xl" }: AuthShellProps) {
  return (
    <div className="arthnex-bg-mesh relative flex min-h-screen flex-col justify-between overflow-x-clip px-4 py-8 sm:px-6 lg:px-8">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 left-1/2 h-80 w-80 -translate-x-1/2 rounded-full bg-[#7C3AED]/15 blur-3xl"
      />

      <header className="relative mx-auto flex w-full max-w-5xl items-center justify-between pb-6">
        <Link
          href="/login"
          className="inline-flex items-center gap-3 rounded-xl focus-visible:outline-2 focus-visible:outline-[#22D3EE]"
        >
          <ArthNexLogoMark />
          <div>
            <span className="block text-xl font-bold tracking-tight text-white">
              ArthNex
            </span>
            <span className="block text-[11px] font-medium text-[#94A3B8]">
              AI Financial Intelligence &amp; MSME Compliance
            </span>
          </div>
        </Link>

        <span className="hidden items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-500/10 px-3 py-1 text-[11px] font-medium text-emerald-300 sm:inline-flex">
          <ShieldCheck className="h-3.5 w-3.5" />
          RLS Tenant Isolation
        </span>
      </header>

      <main className={`relative mx-auto w-full ${maxWidthClass} flex-1 py-4 sm:py-8`}>
        {children}
      </main>

      <footer className="relative mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-2 pt-8 text-[11px] text-[#64748B]">
        <span>
          ArthNex • Sec. 15 / 43B(h) / 37(2)(g) Statutory Cash-Flow Intelligence
        </span>
        <span>Protected by Supabase Auth &amp; PostgreSQL Row Level Security</span>
      </footer>
    </div>
  );
}
