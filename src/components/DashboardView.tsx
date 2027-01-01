"use client";

import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  Clock,
  Download,
  FileText,
  Info,
  MessageSquareWarning,
  Plus,
  ShieldCheck,
  Wallet,
  Zap,
} from "lucide-react";
import { diffDaysIso, type ArbitrageSummary } from "@/lib/arbitrage";
import { formatInr, formatShortDate } from "@/lib/formatters";
import { formatCompactLakhs, getInvoiceStatusPill } from "@/lib/invoiceStatus";
import {
  isActiveFinancialInvoice,
  isConfirmedDuplicate,
  isInDuplicateReviewQueue,
} from "@/lib/invoicePolicy";
import {
  computeInvoiceBalance,
  computePortfolioCashSummary,
  resolveHistoricalInvoiceStatus,
} from "@/lib/paymentLedger";
import type { Invoice, TaxRegime } from "@/lib/types";
import { AnimatedNumber } from "./AnimatedNumber";
import type { NavTab } from "./SidebarNav";

interface DashboardViewProps {
  invoices: Invoice[];
  summary: ArbitrageSummary;
  taxRegime: TaxRegime;
  taxSlabRate: number;
  asOfDate: string;
  actionBusy: boolean;
  onNavigateTab: (tab: NavTab) => void;
  onOpenAddInvoice: () => void;
  onOpenSimulator: () => void;
  onOpenDisputeModal: (invoice?: Invoice) => void;
  onExportMsme1: () => void;
  onMarkPaidAndVoucher: (invoice: Invoice) => void;
  onQuickResolveDispute: (invoice: Invoice) => void;
  onDownloadAuditNote: (invoice: Invoice) => void;
  onViewBreakdown: (invoice: Invoice) => void;
}

function MiniSparkline({
  color,
  points,
  gradientId,
}: {
  color: string;
  points: string;
  gradientId: string;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 96 36"
      className="h-9 w-14 shrink-0 overflow-visible sm:w-16"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <polygon points={`0,36 ${points} 96,36`} fill={`url(#${gradientId})`} />
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="animate-line-draw"
        points={points}
      />
    </svg>
  );
}

export function DashboardView({
  invoices,
  summary,
  taxRegime,
  taxSlabRate,
  asOfDate,
  actionBusy,
  onNavigateTab,
  onOpenAddInvoice,
  onOpenSimulator,
  onOpenDisputeModal,
  onExportMsme1,
  onMarkPaidAndVoucher,
  onQuickResolveDispute,
  onDownloadAuditNote,
  onViewBreakdown,
}: DashboardViewProps) {
  const [chartWindow, setChartWindow] = useState<"this_fy" | "q4_crunch">("this_fy");
  const [hoveredMonthIdx, setHoveredMonthIdx] = useState<number | null>(null);

  const activeInvoices = invoices.filter(isActiveFinancialInvoice);
  const portfolio = computePortfolioCashSummary({ invoices: activeInvoices, asOfDate });

  const coveredPending = activeInvoices.filter(
    (i) =>
      i.status !== "Paid" &&
      computeInvoiceBalance(i, i.payments).outstandingAmount > 0 &&
      i.vendor?.is_43bh_eligible
  );
  const totalCoveredPayables = coveredPending.reduce(
    (sum, i) => sum + computeInvoiceBalance(i, i.payments).outstandingAmount,
    0
  );
  const activeMsmeVendors = new Set(coveredPending.map((i) => i.vendor_id)).size;

  const paidInvoices = activeInvoices.filter(
    (i) => i.status === "Paid" || computeInvoiceBalance(i, i.payments).confirmedPaid > 0
  );

  const criticalInvoices = coveredPending
    .filter((i) => {
      if (i.status !== "Pending" || !i.final_statutory_payment_deadline) return false;
      return diffDaysIso(asOfDate, i.final_statutory_payment_deadline) < 7;
    })
    .sort((a, b) =>
      (a.final_statutory_payment_deadline ?? "").localeCompare(
        b.final_statutory_payment_deadline ?? ""
      )
    );
  const criticalTotal = criticalInvoices.reduce(
    (sum, i) => sum + computeInvoiceBalance(i, i.payments).outstandingAmount,
    0
  );
  const criticalTaxAtRisk = Math.round(criticalTotal * (taxSlabRate / 100));

  const topCritical = criticalInvoices[0];
  const topCriticalDaysLeft = topCritical?.final_statutory_payment_deadline
    ? diffDaysIso(asOfDate, topCritical.final_statutory_payment_deadline)
    : 0;
  const topCriticalOutstanding = topCritical
    ? computeInvoiceBalance(topCritical, topCritical.payments).outstandingAmount
    : 0;
  const topCriticalTax = topCritical
    ? Math.round(topCriticalOutstanding * (taxSlabRate / 100))
    : 0;

  const regimeCitation =
    taxRegime === "ITA_1961_43BH"
      ? "Section 43B(h) Income-tax Act, 1961"
      : "Section 37(2)(g) Income-tax Act, 2025";
  const poMismatchCount = activeInvoices.filter(
    (i) => i.po_match_status === "mismatch" || i.po_match_status === "partial_mismatch"
  ).length;
  const openDiscrepancyCount = activeInvoices.reduce(
    (sum, i) => sum + (i.discrepancies?.filter((d) => d.status === "open").length ?? 0),
    0
  );
  const duplicateFlagCount = invoices.filter(isInDuplicateReviewQueue).length;

  // Dual SVG chart data strictly derived from workspace invoices & payments
  const rawSeries = portfolio.monthlySeries;
  const filteredSeries = chartWindow === "q4_crunch" ? rawSeries.slice(-4) : rawSeries;

  const chartSeries = filteredSeries.map((pt) => {
    const payments = Math.round(pt.scheduledPayables + pt.paidAmount);
    const taxSaved = Math.round(pt.scheduledPayables * (taxSlabRate / 100));
    return {
      label: pt.label,
      payments,
      taxSaved,
    };
  });

  const maxChartY = Math.max(
    100000,
    ...chartSeries.map((d) => Math.max(d.payments, d.taxSaved))
  );

  const chartW = 440;
  const chartH = 196;
  const padX = 44;
  const padY = 18;
  const plotW = chartW - padX * 2;
  const plotH = chartH - padY * 2;

  const toPoints = (getter: (d: (typeof chartSeries)[number]) => number) =>
    chartSeries.map((d, idx) => {
      const x =
        padX +
        (chartSeries.length === 1 ? plotW / 2 : (idx / (chartSeries.length - 1)) * plotW);
      const y = padY + plotH - (getter(d) / maxChartY) * plotH;
      return { x, y, val: getter(d), label: d.label };
    });

  const payPts = toPoints((d) => d.payments);
  const taxPts = toPoints((d) => d.taxSaved);

  const buildSmoothPath = (pts: Array<{ x: number; y: number }>) => {
    if (pts.length === 0) return "";
    return pts
      .map((p, i) => {
        if (i === 0) return `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
        const prev = pts[i - 1];
        const cx = ((prev.x + p.x) / 2).toFixed(1);
        return `C ${cx} ${prev.y.toFixed(1)}, ${cx} ${p.y.toFixed(1)}, ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
      })
      .join(" ");
  };

  const payPath = buildSmoothPath(payPts);
  const taxPath = buildSmoothPath(taxPts);
  const payAreaPath =
    payPts.length > 0
      ? `${payPath} L ${payPts[payPts.length - 1].x.toFixed(1)} ${(padY + plotH).toFixed(1)} L ${payPts[0].x.toFixed(1)} ${(padY + plotH).toFixed(1)} Z`
      : "";

  const urgentVendors = [...coveredPending]
    .sort((a, b) => {
      const da = a.final_statutory_payment_deadline ?? "9999-12-31";
      const db = b.final_statutory_payment_deadline ?? "9999-12-31";
      return da.localeCompare(db);
    })
    .slice(0, 3);

  const avatarGradients = [
    "from-[#3B82F6] to-[#6366F1]",
    "from-[#10B981] to-[#06B6D4]",
    "from-[#8B5CF6] to-[#EC4899]",
  ];
  const barGradients = [
    "from-[#EF4444] to-[#EC4899]",
    "from-[#10B981] to-[#22D3EE]",
    "from-[#8B5CF6] to-[#6366F1]",
  ];

  const priorityInvoices = activeInvoices.slice(0, 5);

  return (
    <div className="animate-page-enter space-y-5">
      {/* Hero Banner */}
      <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-gradient-to-r from-[#0D1330]/90 via-[#12183B]/85 to-[#1D174A]/85 px-5 py-5 backdrop-blur-xl sm:px-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-10 -top-12 h-48 w-80 rounded-full bg-[#6D28D9]/25 blur-3xl"
        />
        <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-white sm:text-[26px]">
              Welcome to{" "}
              <span className="bg-gradient-to-r from-[#60A5FA] via-[#A78BFA] to-[#C084FC] bg-clip-text text-transparent">
                ArthNex
              </span>
            </h1>
            <p className="mt-1 text-sm text-[#CBD5E1]">
              Your AI co-pilot for MSME finance, tax shield protection, and Sec. 15
              compliance.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onOpenAddInvoice}
              className="arthnex-btn-primary inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold sm:w-auto"
            >
              <Plus className="h-4 w-4" />
              Add Invoice
            </button>
          </div>
        </div>
      </div>

      {/* Row 1: 4 Equal KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="saas-card saas-card-interactive flex min-w-0 flex-col justify-between p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#3B82F6]/15 text-[#60A5FA] ring-1 ring-[#3B82F6]/30">
              <Wallet className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <span className="block truncate text-xs font-medium text-[#94A3B8]">
                Outstanding Balance
              </span>
              <span className="block truncate text-[11px] text-[#64748B]">
                Covered MSMEs: {formatInr(totalCoveredPayables)}
              </span>
            </div>
          </div>
          <div className="mt-3 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[clamp(1.2rem,1.45vw,1.6rem)] font-bold leading-tight tracking-tight text-white">
                <AnimatedNumber
                  value={portfolio.totalOutstanding}
                  formatter={formatInr}
                />
              </div>
              <div className="mt-1 text-xs font-medium text-[#34D399]">
                {activeMsmeVendors} Active MSMEs • Paid{" "}
                {formatInr(portfolio.totalConfirmedPaid)}
              </div>
            </div>
            {activeInvoices.length > 0 && portfolio.totalOutstanding > 0 && (
              <MiniSparkline
                color="#38BDF8"
                gradientId="spark-cyan"
                points="0,28 18,22 36,24 54,15 74,17 96,7"
              />
            )}
          </div>
        </div>

        <div className="saas-card saas-card-interactive flex min-w-0 flex-col justify-between p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#EC4899]/15 text-[#F472B6] ring-1 ring-[#EC4899]/30">
              <Clock className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <span className="block truncate text-xs font-medium text-[#94A3B8]">
                Overdue Exposure
              </span>
              <span className="block truncate text-[11px] text-[#64748B]">
                Settled: {paidInvoices.length} invoice(s)
              </span>
            </div>
          </div>
          <div className="mt-3 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[clamp(1.2rem,1.45vw,1.6rem)] font-bold leading-tight tracking-tight text-white">
                <AnimatedNumber value={portfolio.overdueAmount} formatter={formatInr} />
              </div>
              <div
                className={`mt-1 text-xs font-medium ${
                  portfolio.overdueCount > 0 ? "text-[#FB7185]" : "text-[#34D399]"
                }`}
              >
                {portfolio.overdueCount > 0
                  ? `${portfolio.overdueCount} invoice(s) past deadline`
                  : "All dues on time"}
              </div>
            </div>
            {activeInvoices.length > 0 && portfolio.overdueAmount > 0 && (
              <MiniSparkline
                color={portfolio.overdueCount > 0 ? "#F43F5E" : "#10B981"}
                gradientId="spark-overdue"
                points="0,30 20,25 40,22 60,14 78,12 96,5"
              />
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onNavigateTab("purchase_orders")}
          className="saas-card saas-card-interactive flex min-w-0 cursor-pointer flex-col justify-between p-4 text-left sm:p-5"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#6366F1]/15 text-[#818CF8] ring-1 ring-[#6366F1]/30">
              <FileText className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <span className="block truncate text-xs font-medium text-[#94A3B8]">
                PO Match &amp; Discrepancies
              </span>
              <span className="block truncate text-[11px] text-[#64748B]">
                Duplicate Queue: {duplicateFlagCount} flagged
              </span>
            </div>
          </div>
          <div className="mt-3 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[clamp(1.2rem,1.45vw,1.6rem)] font-bold leading-tight tracking-tight text-white">
                <AnimatedNumber
                  value={openDiscrepancyCount}
                  formatter={(n) => `${Math.round(n)} Open`}
                />
              </div>
              <div className="mt-1 text-xs font-medium text-[#60A5FA]">
                {poMismatchCount} PO variance(s) →
              </div>
            </div>
            {activeInvoices.length > 0 &&
              (openDiscrepancyCount > 0 || poMismatchCount > 0) && (
                <MiniSparkline
                  color="#6366F1"
                  gradientId="spark-indigo"
                  points="0,29 22,26 42,19 64,20 82,11 96,6"
                />
              )}
          </div>
        </button>

        <div className="saas-card saas-card-interactive flex min-w-0 flex-col justify-between border-[#EC4899]/35 bg-gradient-to-br from-[#2B123F]/80 via-[#171235]/85 to-[#0D132B]/90 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#EC4899]/20 text-[#FB7185] ring-1 ring-[#EC4899]/40">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <span className="truncate text-xs font-medium text-[#FBCFE8]">
                Critical (&lt; 7 Days)
              </span>
            </div>
            <span
              title={`${regimeCitation} & Section 15 MSMED Act, 2006`}
              className="shrink-0 cursor-help text-[#CBD5E1] hover:text-white"
            >
              <Info className="h-3.5 w-3.5" />
            </span>
          </div>
          <div className="mt-3 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[clamp(1.2rem,1.45vw,1.6rem)] font-bold leading-tight tracking-tight text-white">
                <AnimatedNumber value={criticalTotal} formatter={formatInr} />
              </div>
              <div className="mt-1 text-xs font-medium text-[#FB7185]">
                {criticalInvoices.length} urgent • Tax risk{" "}
                {formatCompactLakhs(criticalTaxAtRisk)}
              </div>
            </div>
            {activeInvoices.length > 0 && criticalTotal > 0 && (
              <MiniSparkline
                color="#EC4899"
                gradientId="spark-pink"
                points="0,30 22,25 40,26 60,16 78,14 96,6"
              />
            )}
          </div>
        </div>
      </div>

      {/* Row 2: Cash Outflow vs Tax Saved (5) + Urgent MSME Vendors (4) + Action Needed & Quick Actions (3) */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-12">
        {/* Cash Outflow vs. Tax Saved */}
        <section className="saas-card flex min-w-0 flex-col justify-between p-5 md:col-span-2 xl:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-white">
                Cash Outflow vs. Tax Saved
              </h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-4 text-xs text-[#94A3B8]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#38BDF8] shadow-[0_0_8px_#38BDF8]" />
                  Scheduled MSME Payments
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#A855F7] shadow-[0_0_8px_#A855F7]" />
                  Tax Penalties Saved
                </span>
              </div>
            </div>
            <div className="inline-flex rounded-xl border border-white/10 bg-white/[0.04] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setChartWindow("this_fy")}
                className={`cursor-pointer rounded-lg px-2.5 py-1 font-medium transition ${
                  chartWindow === "this_fy"
                    ? "bg-[#6D28D9] text-white shadow-sm"
                    : "text-[#94A3B8] hover:text-white"
                }`}
              >
                This FY
              </button>
              <button
                type="button"
                onClick={() => setChartWindow("q4_crunch")}
                className={`cursor-pointer rounded-lg px-2.5 py-1 font-medium transition ${
                  chartWindow === "q4_crunch"
                    ? "bg-[#6D28D9] text-white shadow-sm"
                    : "text-[#94A3B8] hover:text-white"
                }`}
              >
                Q4 Crunch
              </button>
            </div>
          </div>

          <div className="relative mt-4">
            {chartSeries.length === 0 ? (
              <div className="flex h-48 items-center justify-center rounded-xl border border-white/10 bg-white/[0.02] px-4 text-center text-xs text-[#94A3B8]">
                {activeInvoices.length === 0
                  ? "No invoices recorded yet. Add an invoice to generate cash outflow and tax-shield trends."
                  : "No scheduled payment series for the current filter."}
              </div>
            ) : (
              <svg
                viewBox={`0 0 ${chartW} ${chartH}`}
                className="h-52 w-full overflow-visible"
                role="img"
                aria-label="Cash Outflow vs Tax Saved monthly trend"
              >
                <defs>
                  <linearGradient id="areaPay" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.28" />
                    <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.0" />
                  </linearGradient>
                </defs>
                {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                  const y = padY + plotH - t * plotH;
                  const val = Math.round(maxChartY * t);
                  return (
                    <g key={t}>
                      <line
                        x1={padX}
                        y1={y}
                        x2={padX + plotW}
                        y2={y}
                        stroke="rgba(148, 163, 184, 0.14)"
                        strokeDasharray="3 3"
                      />
                      <text
                        x={padX - 8}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-[#94A3B8] text-[9px]"
                      >
                        {val === 0 ? "0" : formatCompactLakhs(val).replace("₹", "")}
                      </text>
                    </g>
                  );
                })}

                {payAreaPath && <path d={payAreaPath} fill="url(#areaPay)" />}
                {payPath && (
                  <path
                    d={payPath}
                    fill="none"
                    stroke="#38BDF8"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    className="animate-line-draw"
                  />
                )}
                {taxPath && (
                  <path
                    d={taxPath}
                    fill="none"
                    stroke="#A855F7"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    className="animate-line-draw"
                  />
                )}

                {payPts.map((pt, idx) => (
                  <g
                    key={pt.label}
                    onMouseEnter={() => setHoveredMonthIdx(idx)}
                    onMouseLeave={() => setHoveredMonthIdx(null)}
                    className="cursor-pointer"
                  >
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={hoveredMonthIdx === idx ? 5.5 : 4}
                      fill="#38BDF8"
                      stroke="#080C21"
                      strokeWidth="2"
                      className="animate-glow-soft"
                    />
                    <circle
                      cx={taxPts[idx].x}
                      cy={taxPts[idx].y}
                      r={hoveredMonthIdx === idx ? 5.5 : 4}
                      fill="#A855F7"
                      stroke="#080C21"
                      strokeWidth="2"
                    />
                    <text
                      x={pt.x}
                      y={chartH - 2}
                      textAnchor="middle"
                      className="fill-[#94A3B8] text-[10px]"
                    >
                      {pt.label}
                    </text>
                  </g>
                ))}
              </svg>
            )}

            {hoveredMonthIdx !== null && chartSeries[hoveredMonthIdx] && (
              <div className="pointer-events-none absolute right-2 top-2 rounded-xl border border-white/15 bg-[#080C21]/95 px-3 py-2 text-[11px] text-white shadow-xl backdrop-blur">
                <div className="font-semibold text-[#CBD5E1]">
                  {chartSeries[hoveredMonthIdx].label}
                </div>
                <div className="tabular-nums text-[#38BDF8]">
                  Payments: {formatInr(chartSeries[hoveredMonthIdx].payments)}
                </div>
                <div className="tabular-nums text-[#C084FC]">
                  Tax Saved: {formatInr(chartSeries[hoveredMonthIdx].taxSaved)}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Urgent MSME Vendors */}
        <section className="saas-card flex min-w-0 flex-col justify-between p-5 xl:col-span-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-white">Urgent MSME Vendors</h2>
            <button
              type="button"
              onClick={() => onNavigateTab("vendors")}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-semibold text-[#A78BFA] hover:text-white"
            >
              View All
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-4 space-y-3.5">
            {urgentVendors.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-8 text-center text-xs text-[#94A3B8]">
                No urgent covered MSME payables pending.
              </div>
            ) : (
              urgentVendors.map((inv, idx) => {
                const name = inv.vendor?.name ?? "MSME Vendor";
                const initials = name
                  .split(/\s+/)
                  .slice(0, 2)
                  .map((w) => w[0]?.toUpperCase() ?? "")
                  .join("");
                const bal = computeInvoiceBalance(inv, inv.payments).outstandingAmount;
                const elapsed = inv.acceptance_date
                  ? Math.max(0, diffDaysIso(inv.acceptance_date, asOfDate))
                  : 0;
                const pct = Math.min(100, Math.round((elapsed / 45) * 100));

                return (
                  <button
                    key={inv.id}
                    type="button"
                    onClick={() => onViewBreakdown(inv)}
                    className="w-full cursor-pointer rounded-xl border border-white/10 bg-white/[0.03] p-3 text-left transition hover:border-[#7C3AED]/45 hover:bg-white/[0.06]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${
                            avatarGradients[idx % avatarGradients.length]
                          } text-xs font-bold text-white shadow`}
                        >
                          {initials || "MS"}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-white">
                            {name}
                          </div>
                          <div className="text-[11px] text-[#94A3B8]">
                            {inv.vendor?.enterprise_tier} • {elapsed}/45d elapsed
                          </div>
                        </div>
                      </div>
                      <span className="tabular-nums shrink-0 text-xs font-bold text-white">
                        {formatInr(bal)}
                      </span>
                    </div>
                    <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r ${
                          barGradients[idx % barGradients.length]
                        }`}
                        style={{ width: `${Math.max(10, pct)}%` }}
                      />
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Action Needed + Quick Actions */}
        <div className="flex min-w-0 flex-col gap-4 xl:col-span-3">
          <div className="relative overflow-hidden rounded-2xl border border-[#8B5CF6]/45 bg-gradient-to-br from-[#5B21B6]/90 via-[#4F46E5]/85 to-[#2563EB]/80 p-5 text-white shadow-xl shadow-[#4F46E5]/25">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-white/15">
                <Zap className="h-4 w-4 text-amber-300" />
              </span>
              <h2 className="text-sm font-bold">Action Needed</h2>
            </div>
            {topCritical ? (
              <p className="mt-2.5 text-xs leading-relaxed text-indigo-100">
                <strong className="text-white">{topCritical.vendor?.name}</strong> (
                <span className="tabular-nums font-semibold text-white">
                  {formatInr(topCriticalOutstanding)}
                </span>
                ){" "}
                {topCriticalDaysLeft < 0
                  ? `is overdue by ${Math.abs(topCriticalDaysLeft)} days`
                  : `expires in ${topCriticalDaysLeft} days`}
                . Protect{" "}
                <strong className="tabular-nums text-[#6EE7B7]">
                  {formatInr(topCriticalTax)}
                </strong>{" "}
                before March 31.
              </p>
            ) : activeInvoices.length === 0 ? (
              <p className="mt-2.5 text-xs leading-relaxed text-indigo-100">
                Add your first supplier invoice to start tracking 45-day statutory
                deadlines and cash-vs-tax trade-offs.
              </p>
            ) : (
              <p className="mt-2.5 text-xs leading-relaxed text-indigo-100">
                {criticalInvoices.length} urgent bill(s) near statutory cutoff. Simulate
                cash-vs-tax allocation now.
              </p>
            )}
            <button
              type="button"
              onClick={onOpenSimulator}
              className="mt-4 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white/15 px-3 py-2 text-xs font-semibold text-white ring-1 ring-white/25 transition hover:bg-white/25"
            >
              Optimize March 31 Cash
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="saas-card flex-1 p-4">
            <h2 className="text-sm font-semibold text-white">Quick Actions</h2>
            <div className="mt-3 space-y-2">
              <button
                type="button"
                onClick={onOpenAddInvoice}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-left text-xs font-medium text-[#E2E8F0] transition hover:border-[#7C3AED]/45 hover:bg-white/[0.08]"
              >
                <Plus className="h-3.5 w-3.5 text-[#A78BFA]" />
                Add / Parse Invoice
              </button>
              <button
                type="button"
                onClick={onOpenSimulator}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-left text-xs font-medium text-[#E2E8F0] transition hover:border-[#7C3AED]/45 hover:bg-white/[0.08]"
              >
                <Calculator className="h-3.5 w-3.5 text-[#38BDF8]" />
                March 31 Tax Simulator
              </button>
              <button
                type="button"
                onClick={() => onOpenDisputeModal()}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-left text-xs font-medium text-[#E2E8F0] transition hover:border-[#7C3AED]/45 hover:bg-white/[0.08]"
              >
                <MessageSquareWarning className="h-3.5 w-3.5 text-[#F472B6]" />
                Log Quality Dispute
              </button>
              <button
                type="button"
                onClick={onExportMsme1}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-left text-xs font-medium text-[#E2E8F0] transition hover:border-[#7C3AED]/45 hover:bg-white/[0.08]"
              >
                <Download className="h-3.5 w-3.5 text-[#34D399]" />
                Export Form MSME-1 CSV
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Row 3: Priority Invoices (8) + Tax-Shield Summary (4) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        <section className="saas-card min-w-0 overflow-hidden xl:col-span-8">
          <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
            <h2 className="text-base font-semibold text-white">Priority Invoices</h2>
            <button
              type="button"
              onClick={() => onNavigateTab("invoices")}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-semibold text-[#A78BFA] hover:text-white"
            >
              View All
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 bg-white/[0.02] text-[#94A3B8]">
                  <th className="px-5 py-3 font-semibold">Vendor</th>
                  <th className="px-4 py-3 font-semibold">Legal Due Date</th>
                  <th className="px-4 py-3 text-right font-semibold">Amount</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-5 py-3 text-right font-semibold">Next Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {priorityInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center text-[#94A3B8]">
                      No invoices recorded in this workspace yet. Click{" "}
                      <strong className="text-white">Add Invoice</strong> to begin.
                    </td>
                  </tr>
                ) : (
                  priorityInvoices.map((inv) => {
                    const pill = getInvoiceStatusPill(inv, asOfDate);
                    const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
                    const asOfStatus = resolveHistoricalInvoiceStatus(
                      inv,
                      inv.payments,
                      asOfDate
                    );
                    const displayAmount =
                      asOfStatus === "Paid" ? bal.totalAmount : bal.outstandingAmount;
                    const pillStyle = /Critical|Overdue|Duplicate/i.test(pill.label)
                      ? "bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/35"
                      : /Due|Review|Pending/i.test(pill.label)
                        ? "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/35"
                        : /Paid|On Time/i.test(pill.label)
                          ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/35"
                          : /Disputed/i.test(pill.label)
                            ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/35"
                            : "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15";

                    return (
                      <tr
                        key={inv.id}
                        onClick={() => onViewBreakdown(inv)}
                        className="cursor-pointer transition hover:bg-white/[0.04]"
                      >
                        <td className="px-5 py-3.5 font-semibold text-white">
                          <div>{inv.vendor?.name ?? "Unknown Vendor"}</div>
                          <div className="font-mono text-[11px] font-normal text-[#94A3B8]">
                            {inv.invoice_number}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 text-[#CBD5E1]">
                          {inv.final_statutory_payment_deadline
                            ? formatShortDate(inv.final_statutory_payment_deadline)
                            : "Pending Defect Fix"}
                        </td>
                        <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-white">
                          {formatInr(displayAmount)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5">
                          <span
                            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${pillStyle}`}
                          >
                            {pill.label}
                          </span>
                        </td>
                        <td
                          className="whitespace-nowrap px-5 py-3.5 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {asOfStatus === "Paid" ? (
                            <button
                              type="button"
                              onClick={() => onDownloadAuditNote(inv)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                            >
                              <Download className="h-3 w-3" />
                              Voucher
                            </button>
                          ) : inv.status === "Disputed" ? (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => onQuickResolveDispute(inv)}
                              className="cursor-pointer rounded-lg border border-sky-400/30 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-50"
                            >
                              Mark Fixed
                            </button>
                          ) : isConfirmedDuplicate(inv) ? (
                            <span className="text-[11px] font-semibold text-rose-300">
                              Duplicate — Blocked
                            </span>
                          ) : inv.vendor?.supplier_eligibility_status ===
                            "Not_Eligible" ? (
                            <span className="text-[11px] text-[#94A3B8]">No Rush</span>
                          ) : bal.outstandingAmount <= 0 ? (
                            <button
                              type="button"
                              disabled
                              className="cursor-not-allowed rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-[11px] font-semibold text-[#94A3B8] opacity-60"
                            >
                              Settled
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => onMarkPaidAndVoucher(inv)}
                              className="arthnex-btn-primary cursor-pointer rounded-lg px-3 py-1.5 text-[11px] font-semibold disabled:opacity-50"
                            >
                              Review payment{" "}
                              {formatCompactLakhs(
                                Math.round(bal.outstandingAmount * (taxSlabRate / 100))
                              )}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="saas-card flex min-w-0 flex-col justify-between p-5 xl:col-span-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#6366F1]/15 text-[#A78BFA] ring-1 ring-[#6366F1]/30">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <h2 className="text-base font-semibold text-white">Tax-Shield Summary</h2>
            </div>
            <p className="mt-4 text-xs text-[#94A3B8]">Total Tax Protected</p>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className="text-3xl font-bold tracking-tight text-white">
                <AnimatedNumber
                  value={summary.estimatedTaxImpactProtected}
                  formatter={formatInr}
                />
              </span>
              <span className="text-xs font-semibold text-[#34D399]">
                ↑ {taxSlabRate.toFixed(2)}%
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-[#94A3B8]">
              {summary.rateStatus !== "unavailable" &&
              summary.nominalSec16RatePercent !== null ? (
                <>
                  Avoids {summary.nominalSec16RatePercent.toFixed(2)}% p.a. compounding
                  interest (3× RBI Bank Rate
                  {summary.rateStatus === "override"
                    ? ", manual override"
                    : summary.rateEffectiveFrom
                      ? `, effective ${summary.rateEffectiveFrom}`
                      : ""}
                  ) under <span className="text-[#CBD5E1]">{regimeCitation}</span>.
                </>
              ) : (
                <>
                  Sec. 16 compounding interest rate unavailable (no verified RBI Bank Rate
                  effective for {asOfDate}) under{" "}
                  <span className="text-[#CBD5E1]">{regimeCitation}</span>.
                </>
              )}
            </p>
          </div>
          {activeInvoices.length > 0 && summary.estimatedTaxImpactProtected > 0 ? (
            <div className="mt-4">
              <svg
                aria-hidden="true"
                viewBox="0 0 260 64"
                className="h-16 w-full overflow-visible"
              >
                <defs>
                  <linearGradient id="taxShieldGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#A855F7" stopOpacity="0.35" />
                    <stop offset="100%" stopColor="#A855F7" stopOpacity="0.0" />
                  </linearGradient>
                </defs>
                <path
                  d="M 0 58 C 45 55, 95 48, 140 36 C 185 24, 225 14, 256 6 L 256 64 L 0 64 Z"
                  fill="url(#taxShieldGrad)"
                />
                <path
                  d="M 0 58 C 45 55, 95 48, 140 36 C 185 24, 225 14, 256 6"
                  fill="none"
                  stroke="#A855F7"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  className="animate-line-draw"
                />
                <circle
                  cx="256"
                  cy="6"
                  r="4.5"
                  fill="#C084FC"
                  className="animate-glow-soft"
                />
              </svg>
            </div>
          ) : (
            <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2.5 text-[11px] text-[#94A3B8]">
              Add eligible MSME invoices to model tax-shield protection.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
