"use client";

import { useState } from "react";
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  ShieldAlert,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { formatInr } from "@/lib/formatters";
import { isActiveFinancialInvoice } from "@/lib/invoicePolicy";
import { computeInvoiceBalance } from "@/lib/paymentLedger";
import type { Invoice } from "@/lib/types";
import { AnimatedNumber } from "./AnimatedNumber";

interface VendorsViewProps {
  invoices: Invoice[];
  asOfDate: string;
  isBusy: boolean;
  onVerifyVendor: (invoice: Invoice) => Promise<void>;
  onSelectInvoice: (invoice: Invoice) => void;
}

type VendorFilter = "all" | "eligible" | "exempt" | "pending";

export function VendorsView({
  invoices,
  asOfDate,
  isBusy,
  onVerifyVendor,
  onSelectInvoice,
}: VendorsViewProps) {
  const [filter, setFilter] = useState<VendorFilter>("all");
  const [selectedVendorId, setSelectedVendorId] = useState<string | null>(null);

  const vendorMap = new Map<
    string,
    {
      invoice: Invoice;
      totalAmount: number;
      outstandingAmount: number;
      invoiceCount: number;
    }
  >();

  for (const inv of invoices) {
    if (!inv.vendor) continue;
    const isActive = isActiveFinancialInvoice(inv);
    const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
    const existing = vendorMap.get(inv.vendor.id);
    if (existing) {
      if (isActive) {
        existing.totalAmount += Number(inv.amount);
        existing.outstandingAmount += bal.outstandingAmount;
        existing.invoiceCount += 1;
        if (!isActiveFinancialInvoice(existing.invoice)) {
          existing.invoice = inv;
        }
      }
    } else {
      vendorMap.set(inv.vendor.id, {
        invoice: inv,
        totalAmount: isActive ? Number(inv.amount) : 0,
        outstandingAmount: isActive ? bal.outstandingAmount : 0,
        invoiceCount: isActive ? 1 : 0,
      });
    }
  }

  const allVendors = [...vendorMap.values()];
  const verifiedCount = allVendors.filter(
    (v) => v.invoice.vendor?.supplier_eligibility_status === "Eligible"
  ).length;
  const pendingCount = allVendors.filter(
    (v) =>
      v.invoice.vendor?.supplier_eligibility_status === "Pending_Verification" ||
      v.invoice.vendor?.supplier_eligibility_status === "Historical_Status_Review"
  ).length;
  const exemptCount = allVendors.filter(
    (v) => v.invoice.vendor?.supplier_eligibility_status === "Not_Eligible"
  ).length;
  const totalOutstanding = allVendors.reduce((s, v) => s + v.outstandingAmount, 0);

  const filtered = allVendors.filter(({ invoice }) => {
    const status = invoice.vendor?.supplier_eligibility_status;
    if (filter === "all") return true;
    if (filter === "eligible") return status === "Eligible";
    if (filter === "exempt") return status === "Not_Eligible";
    return status === "Pending_Verification" || status === "Historical_Status_Review";
  });

  const activeEntry =
    allVendors.find((v) => v.invoice.vendor?.id === selectedVendorId) ??
    filtered[0] ??
    allVendors[0] ??
    null;

  // Tier Distribution for Donut Chart
  const microCount = allVendors.filter(
    (v) => v.invoice.vendor?.enterprise_tier === "Micro"
  ).length;
  const smallCount = allVendors.filter(
    (v) => v.invoice.vendor?.enterprise_tier === "Small"
  ).length;
  const otherCount = Math.max(0, allVendors.length - microCount - smallCount);
  const donutTotal = Math.max(1, allVendors.length);
  const r = 36;
  const circ = 2 * Math.PI * r;
  const microArc = (microCount / donutTotal) * circ;
  const smallArc = (smallCount / donutTotal) * circ;
  const otherArc = (otherCount / donutTotal) * circ;

  const maxVendorOut = Math.max(100000, ...allVendors.map((v) => v.outstandingAmount));

  return (
    <div className="animate-page-enter space-y-5">
      <div>
        <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white">
          <Building2 className="h-6 w-6 text-[#A78BFA]" />
          MSME Vendors
        </h1>
        <p className="mt-0.5 text-sm text-[#94A3B8]">
          Vendor ledger, Udyam verification, statutory eligibility, and payment health.
        </p>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#6366F1]/15 text-[#A78BFA] ring-1 ring-[#6366F1]/30">
              <Building2 className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Total Vendors</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={allVendors.length}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-[#94A3B8]">
            {microCount} Micro • {smallCount} Small
          </div>
        </div>

        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Self-Verified MSMEs</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={verifiedCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-emerald-300">
            {allVendors.length > 0
              ? `${Math.round((verifiedCount / allVendors.length) * 100)}% of total (manual / synthetic)`
              : "0% of total"}
          </div>
        </div>

        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Pending Verification</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={pendingCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-amber-300">
            {exemptCount} Exempt / Non-MSME
          </div>
        </div>

        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#3B82F6]/15 text-[#38BDF8] ring-1 ring-[#3B82F6]/30">
              <Wallet className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Total Outstanding</div>
              <div className="text-xl font-bold text-white">
                <AnimatedNumber value={totalOutstanding} formatter={formatInr} />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-[#38BDF8]">Live unpaid balance</div>
        </div>
      </div>

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "all", label: "All Vendors", count: allVendors.length },
            { id: "eligible", label: "MSME Covered", count: verifiedCount },
            { id: "exempt", label: "Exempt", count: exemptCount },
            { id: "pending", label: "Pending Verify", count: pendingCount },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition ${
              filter === tab.id
                ? "border-[#8B5CF6]/60 bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-sm"
                : "border-white/10 bg-white/[0.04] text-[#94A3B8] hover:bg-white/[0.08] hover:text-white"
            }`}
          >
            {tab.label}
            <span className="tabular-nums rounded-full bg-white/15 px-1.5 text-[10px] font-semibold">
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      {/* Main Grid: Vendor Table + Charts (8) + Vendor Inspector (4) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        <div className="min-w-0 space-y-5 xl:col-span-8">
          <div className="saas-card overflow-hidden">
            {/* Mobile card layout (BUG-14) */}
            <div className="divide-y divide-white/10 md:hidden">
              {filtered.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-[#94A3B8]">
                  No vendors match the selected filter.
                </div>
              ) : (
                filtered.map(
                  ({ invoice, totalAmount, outstandingAmount, invoiceCount }) => {
                    const v = invoice.vendor!;
                    const isSel = activeEntry?.invoice.vendor?.id === v.id;
                    const initials = v.name
                      .split(/\s+/)
                      .slice(0, 2)
                      .map((w) => w[0]?.toUpperCase() ?? "")
                      .join("");
                    const tierCls =
                      v.enterprise_tier === "Micro"
                        ? "bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/35"
                        : v.enterprise_tier === "Small"
                          ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/35"
                          : "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15";
                    const canConfirmCheck =
                      v.supplier_eligibility_status === "Pending_Verification" &&
                      v.udyam_format_valid &&
                      (v.enterprise_tier === "Micro" || v.enterprise_tier === "Small") &&
                      (v.activity_type === "Manufacturing" ||
                        v.activity_type === "Service");

                    return (
                      <div
                        key={`mob-${v.id}`}
                        onClick={() => setSelectedVendorId(v.id)}
                        className={`cursor-pointer space-y-2.5 p-4 text-xs transition hover:bg-white/[0.04] ${
                          isSel ? "bg-[#6D28D9]/15" : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#6366F1] to-[#EC4899] text-[11px] font-bold text-white">
                              {initials || "MS"}
                            </span>
                            <div className="min-w-0">
                              <div className="truncate font-semibold text-white">
                                {v.name}
                              </div>
                              <div className="truncate font-mono text-[10px] text-[#94A3B8]">
                                {v.udyam_number ?? "No Udyam Number"} • {invoiceCount}{" "}
                                inv.
                              </div>
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${tierCls}`}
                          >
                            {v.enterprise_tier}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                          <div>
                            <div className="text-[10px] text-[#94A3B8]">Outstanding</div>
                            <div className="tabular-nums font-semibold text-white">
                              {formatInr(outstandingAmount)}
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-[10px] text-[#94A3B8]">Billed</div>
                            <div className="tabular-nums text-[#CBD5E1]">
                              {formatInr(totalAmount)}
                            </div>
                          </div>
                        </div>

                        <div
                          className="flex flex-wrap items-center justify-between gap-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <span className="text-[11px] text-[#CBD5E1]">
                            {v.activity_type} •{" "}
                            {v.supplier_eligibility_status === "Eligible"
                              ? "Covered"
                              : v.supplier_eligibility_status === "Not_Eligible"
                                ? "Exempt"
                                : v.supplier_eligibility_status ===
                                    "Historical_Status_Review"
                                  ? "Historical Review"
                                  : "Pending Verify"}
                          </span>
                          <div className="flex items-center gap-1.5">
                            {canConfirmCheck && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void onVerifyVendor(invoice)}
                                className="cursor-pointer rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-400/35 hover:bg-emerald-500/30 disabled:opacity-50"
                              >
                                Confirm Check
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onSelectInvoice(invoice)}
                              className="cursor-pointer rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-[#A78BFA] hover:bg-white/10 hover:text-white"
                            >
                              Inspect
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  }
                )
              )}
            </div>

            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 bg-white/[0.03] text-[#94A3B8]">
                    <th className="px-5 py-3 font-semibold">Vendor &amp; Udyam</th>
                    <th className="px-4 py-3 font-semibold">Tier</th>
                    <th className="px-4 py-3 font-semibold">Activity</th>
                    <th className="px-4 py-3 text-right font-semibold">Outstanding</th>
                    <th className="px-4 py-3 font-semibold">Eligibility</th>
                    <th className="px-5 py-3 text-right font-semibold">Next Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-5 py-10 text-center text-[#94A3B8]">
                        No vendors match the selected filter.
                      </td>
                    </tr>
                  ) : (
                    filtered.map(
                      ({ invoice, totalAmount, outstandingAmount, invoiceCount }) => {
                        const v = invoice.vendor!;
                        const isSel = activeEntry?.invoice.vendor?.id === v.id;
                        const initials = v.name
                          .split(/\s+/)
                          .slice(0, 2)
                          .map((w) => w[0]?.toUpperCase() ?? "")
                          .join("");
                        const tierCls =
                          v.enterprise_tier === "Micro"
                            ? "bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/35"
                            : v.enterprise_tier === "Small"
                              ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/35"
                              : "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15";

                        const canConfirmCheck =
                          v.supplier_eligibility_status === "Pending_Verification" &&
                          v.udyam_format_valid &&
                          (v.enterprise_tier === "Micro" ||
                            v.enterprise_tier === "Small") &&
                          (v.activity_type === "Manufacturing" ||
                            v.activity_type === "Service");

                        return (
                          <tr
                            key={v.id}
                            onClick={() => setSelectedVendorId(v.id)}
                            className={`cursor-pointer transition hover:bg-white/[0.05] ${
                              isSel ? "bg-[#6D28D9]/15" : ""
                            }`}
                          >
                            <td className="px-5 py-3.5">
                              <div className="flex items-center gap-2.5">
                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#6366F1] to-[#EC4899] text-[11px] font-bold text-white">
                                  {initials || "MS"}
                                </span>
                                <div>
                                  <div className="font-semibold text-white">{v.name}</div>
                                  <div className="font-mono text-[11px] text-[#94A3B8]">
                                    {v.udyam_number ?? "No Udyam Number"} • {invoiceCount}{" "}
                                    invoice(s)
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3.5">
                              <span
                                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${tierCls}`}
                              >
                                {v.enterprise_tier}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3.5 text-[#CBD5E1]">
                              {v.activity_type}
                            </td>
                            <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-white">
                              <div>{formatInr(outstandingAmount)}</div>
                              <div className="text-[10px] font-normal text-[#94A3B8]">
                                Billed {formatInr(totalAmount)}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3.5">
                              {v.supplier_eligibility_status === "Eligible" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                                  <ShieldCheck className="h-3 w-3" />
                                  Covered
                                </span>
                              ) : v.supplier_eligibility_status === "Not_Eligible" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-[#CBD5E1]">
                                  <CheckCircle2 className="h-3 w-3" />
                                  Exempt
                                </span>
                              ) : v.supplier_eligibility_status ===
                                "Historical_Status_Review" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                                  <ShieldAlert className="h-3 w-3" />
                                  Historical Review
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                                  <AlertCircle className="h-3 w-3" />
                                  Pending Verify
                                </span>
                              )}
                            </td>
                            <td
                              className="whitespace-nowrap px-5 py-3.5 text-right"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="flex items-center justify-end gap-1.5">
                                {canConfirmCheck && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void onVerifyVendor(invoice)}
                                    title="Confirm after manually checking the supplier certificate on the official Udyam portal (no government API is queried)."
                                    className="cursor-pointer rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-400/35 hover:bg-emerald-500/30 disabled:opacity-50"
                                  >
                                    Confirm Check
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => onSelectInvoice(invoice)}
                                  className="cursor-pointer rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-[#A78BFA] hover:bg-white/10 hover:text-white"
                                >
                                  Inspect
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      }
                    )
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Charts Row: Vendor Outstanding Bars + Tier Distribution Donut */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="saas-card p-5">
              <h2 className="text-sm font-semibold text-white">
                Vendor Outstanding Breakdown
              </h2>
              {allVendors.length === 0 ? (
                <div className="mt-6 text-xs text-[#94A3B8]">
                  No vendors recorded in this workspace yet.
                </div>
              ) : (
                <div className="mt-4 space-y-2.5">
                  {allVendors.slice(0, 5).map(({ invoice, outstandingAmount }) => {
                    const pct = Math.max(
                      6,
                      Math.round((outstandingAmount / maxVendorOut) * 100)
                    );
                    return (
                      <div key={invoice.vendor!.id} className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="truncate text-[#CBD5E1]">
                            {invoice.vendor!.name}
                          </span>
                          <span className="tabular-nums font-semibold text-white">
                            {formatInr(outstandingAmount)}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#7C3AED] to-[#38BDF8]"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="saas-card p-5">
              <h2 className="text-sm font-semibold text-white">
                Vendor Tier Distribution
              </h2>
              {allVendors.length === 0 ? (
                <div className="mt-6 text-xs text-[#94A3B8]">
                  No vendor tier data available yet.
                </div>
              ) : (
                <div className="mt-4 flex items-center gap-6">
                  <svg viewBox="0 0 100 100" className="h-28 w-28 shrink-0">
                    <circle
                      cx="50"
                      cy="50"
                      r={r}
                      fill="none"
                      stroke="rgba(255,255,255,0.08)"
                      strokeWidth="12"
                    />
                    {microArc > 0 && (
                      <circle
                        cx="50"
                        cy="50"
                        r={r}
                        fill="none"
                        stroke="#A855F7"
                        strokeWidth="12"
                        strokeDasharray={`${microArc} ${circ}`}
                        transform="rotate(-90 50 50)"
                      />
                    )}
                    {smallArc > 0 && (
                      <circle
                        cx="50"
                        cy="50"
                        r={r}
                        fill="none"
                        stroke="#38BDF8"
                        strokeWidth="12"
                        strokeDasharray={`${smallArc} ${circ}`}
                        strokeDashoffset={-microArc}
                        transform="rotate(-90 50 50)"
                      />
                    )}
                    {otherArc > 0 && (
                      <circle
                        cx="50"
                        cy="50"
                        r={r}
                        fill="none"
                        stroke="#94A3B8"
                        strokeWidth="12"
                        strokeDasharray={`${otherArc} ${circ}`}
                        strokeDashoffset={-(microArc + smallArc)}
                        transform="rotate(-90 50 50)"
                      />
                    )}
                    <text
                      x="50"
                      y="48"
                      textAnchor="middle"
                      className="fill-white text-sm font-bold"
                    >
                      {allVendors.length}
                    </text>
                    <text
                      x="50"
                      y="60"
                      textAnchor="middle"
                      className="fill-[#94A3B8] text-[8px]"
                    >
                      Vendors
                    </text>
                  </svg>

                  <div className="space-y-2 text-xs">
                    <div className="flex items-center gap-2 text-[#CBD5E1]">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#A855F7]" />
                      <span>
                        Micro: <strong className="text-white">{microCount}</strong>
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[#CBD5E1]">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#38BDF8]" />
                      <span>
                        Small: <strong className="text-white">{smallCount}</strong>
                      </span>
                    </div>
                    {otherCount > 0 && (
                      <div className="flex items-center gap-2 text-[#CBD5E1]">
                        <span className="h-2.5 w-2.5 rounded-full bg-[#94A3B8]" />
                        <span>
                          Other / Exempt:{" "}
                          <strong className="text-white">{otherCount}</strong>
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Vendor Inspector */}
        <div className="min-w-0 xl:col-span-4">
          {!activeEntry || !activeEntry.invoice.vendor ? (
            <div className="saas-card p-5 text-xs text-[#94A3B8]">
              Add an invoice or supplier to inspect vendor Udyam details and payment
              health.
            </div>
          ) : (
            <div className="saas-card space-y-4 p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-white">
                    {activeEntry.invoice.vendor.name}
                  </h2>
                  <p className="mt-0.5 font-mono text-xs text-[#94A3B8]">
                    {activeEntry.invoice.vendor.udyam_number ?? "No Udyam Number"}
                  </p>
                </div>
                <span className="rounded-full bg-[#6D28D9]/25 px-2.5 py-0.5 text-[11px] font-semibold text-[#C4B5FD] ring-1 ring-[#8B5CF6]/40">
                  {activeEntry.invoice.vendor.enterprise_tier}
                </span>
              </div>

              <details className="text-sm">
                <summary>Spend history and comparison records</summary>
                {(() => {
                  const sample = invoices.filter(
                    (i) =>
                      i.vendor_id === activeEntry.invoice.vendor_id &&
                      i.delivery_date <= asOfDate &&
                      isActiveFinancialInvoice(i)
                  );
                  const total = sample.reduce((s, i) => s + Number(i.amount), 0);
                  return (
                    <>
                      <p>
                        INR · through {asOfDate} · {sample.length} active invoices.{" "}
                        {sample.length < 3
                          ? "Insufficient history for amount comparisons."
                          : "Each amount is compared with the mean of the other active invoices."}
                      </p>
                      {sample.map((i) => (
                        <p key={i.id}>
                          <button onClick={() => onSelectInvoice(i)}>
                            {i.invoice_number} · {i.delivery_date} · {formatInr(i.amount)}
                          </button>
                          {sample.length >= 3 && (
                            <>
                              {" "}
                              · other-invoice mean{" "}
                              {formatInr((total - i.amount) / (sample.length - 1))}
                            </>
                          )}
                        </p>
                      ))}
                    </>
                  );
                })()}
              </details>
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">Outstanding Balance</span>
                  <span className="tabular-nums font-bold text-white">
                    {formatInr(activeEntry.outstandingAmount)}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">Total Billed</span>
                  <span className="tabular-nums font-semibold text-[#CBD5E1]">
                    {formatInr(activeEntry.totalAmount)}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">Activity Type</span>
                  <span className="font-medium text-white">
                    {activeEntry.invoice.vendor.activity_type}
                  </span>
                </div>
              </div>

              {activeEntry.invoice.vendor.eligibility_reason && (
                <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3 text-xs leading-relaxed text-[#CBD5E1]">
                  {activeEntry.invoice.vendor.eligibility_reason}
                </div>
              )}

              <div className="flex flex-col gap-2 pt-1">
                {activeEntry.invoice.vendor.supplier_eligibility_status ===
                  "Pending_Verification" &&
                  activeEntry.invoice.vendor.udyam_format_valid &&
                  (activeEntry.invoice.vendor.enterprise_tier === "Micro" ||
                    activeEntry.invoice.vendor.enterprise_tier === "Small") &&
                  (activeEntry.invoice.vendor.activity_type === "Manufacturing" ||
                    activeEntry.invoice.vendor.activity_type === "Service") && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onVerifyVendor(activeEntry.invoice)}
                      title="Confirm after manually checking the supplier certificate on the official Udyam portal (no government API is queried)."
                      className="w-full cursor-pointer rounded-xl bg-emerald-500/20 px-3 py-2 text-xs font-semibold text-emerald-300 ring-1 ring-emerald-400/35 hover:bg-emerald-500/30 disabled:opacity-50"
                    >
                      Confirm Portal Check
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => onSelectInvoice(activeEntry.invoice)}
                  className="arthnex-btn-primary w-full cursor-pointer rounded-xl px-3 py-2 text-xs font-semibold"
                >
                  Inspect Supplier Invoice
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
