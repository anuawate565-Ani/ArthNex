"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Info,
  ShieldCheck,
  TrendingUp,
  Wallet,
  Zap,
} from "lucide-react";
import type { ArbitrageSummary } from "@/lib/arbitrage";
import {
  getFinancialYearForRegime,
  isDateWithinFinancialYear,
} from "@/lib/financialYear";
import { formatInr, formatShortDate } from "@/lib/formatters";
import type { TaxRegime } from "@/lib/types";
import { AnimatedNumber } from "./AnimatedNumber";

interface LiquidityOptimizerProps {
  availableCashBudget: number;
  taxSlabRate: number;
  taxRegime: TaxRegime;
  rbiOverrideRate: number | null;
  asOfDate: string;
  isSandboxActive?: boolean;
  summary: ArbitrageSummary;
  onChangeBudget: (val: number) => void;
  onChangeTaxRate: (val: number) => void;
  onChangeTaxRegime: (regime: TaxRegime) => void;
  onChangeRbiOverride: (val: number | null) => void;
  onChangeAsOfDate: (isoDate: string) => void;
}

export function LiquidityOptimizer({
  availableCashBudget,
  taxSlabRate,
  taxRegime,
  rbiOverrideRate,
  asOfDate,
  isSandboxActive = false,
  summary,
  onChangeBudget,
  onChangeTaxRate,
  onChangeTaxRegime,
  onChangeRbiOverride,
  onChangeAsOfDate,
}: LiquidityOptimizerProps) {
  const [scenarioView, setScenarioView] = useState<"cash" | "tax">("cash");
  const [rbiDraft, setRbiDraft] = useState<string | null>(null);
  const [rbiError, setRbiError] = useState<string | null>(null);
  const maxSlider = Math.max(2500000, availableCashBudget);

  const totalBarDenom = Math.max(1, summary.totalPayables);
  const payNowAmt = summary.cashAllocated;

  const unfundedPrincipal = Math.max(0, summary.unfundedPrincipal);
  const disputedAndPendingPrincipal = Math.max(0, summary.workingCapitalPreserved);
  const fyConfig = getFinancialYearForRegime(taxRegime);
  const asOfOutOfFy = !isDateWithinFinancialYear(asOfDate, taxRegime);

  const pctPayNow = Math.min(100, (payNowAmt / totalBarDenom) * 100);
  const pctUnfunded = Math.min(
    100 - pctPayNow,
    (unfundedPrincipal / totalBarDenom) * 100
  );
  const pctPreserved = Math.max(0, 100 - pctPayNow - pctUnfunded);

  // Donut breakdown of Tax Impact & Interest
  const interestForDonut = summary.totalEstimatedInterestExposure ?? 0;
  const donutTotal = Math.max(
    1,
    summary.estimatedTaxImpactProtected + summary.unfundedTaxExposure + interestForDonut
  );
  const r = 36;
  const circ = 2 * Math.PI * r;
  const arcProtected = (summary.estimatedTaxImpactProtected / donutTotal) * circ;
  const arcUnfunded = (summary.unfundedTaxExposure / donutTotal) * circ;
  const arcInterest = (interestForDonut / donutTotal) * circ;

  return (
    <section className="saas-card min-w-0 p-4 sm:p-6">
      <div className="flex flex-col gap-4 border-b border-white/10 pb-5 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center gap-2 text-lg font-bold text-white">
              <Zap className="h-5 w-5 text-[#A78BFA]" />
              Cash-vs-Tax Arbitrage Optimizer (0/1 Knapsack)
            </h2>
            <span className="inline-flex items-center rounded-full bg-[#6D28D9]/25 px-2.5 py-0.5 text-[11px] font-semibold text-[#C4B5FD] ring-1 ring-[#8B5CF6]/40">
              Deterministic Sec. 15 / 16 Engine
            </span>
          </div>
          <p className="mt-1 text-xs text-[#94A3B8]">
            Selects the exact non-split subset of eligible MSE invoices due on or before{" "}
            <span className="font-mono font-semibold text-white">
              {summary.fyEndDate}
            </span>{" "}
            to maximize estimated tax deduction protected within available cash.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap rounded-xl border border-white/10 bg-white/[0.04] p-0.5">
            <button
              type="button"
              onClick={() => onChangeTaxRegime("ITA_1961_43BH")}
              className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                taxRegime === "ITA_1961_43BH"
                  ? "bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-sm"
                  : "text-[#94A3B8] hover:text-white"
              }`}
            >
              FY 2025–26 • Sec. 43B(h)
            </button>
            <button
              type="button"
              onClick={() => onChangeTaxRegime("ITA_2025_37_2_G")}
              className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                taxRegime === "ITA_2025_37_2_G"
                  ? "bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-sm"
                  : "text-[#94A3B8] hover:text-white"
              }`}
            >
              FY 2026–27+ • Sec. 37(2)(g)
            </button>
          </div>

          <div className="flex w-full items-center justify-between gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-2.5 py-1 sm:w-auto sm:justify-start">
            <label
              htmlFor="as-of-date"
              className="text-[11px] font-medium text-[#94A3B8]"
            >
              As-Of:
            </label>
            <input
              id="as-of-date"
              type="date"
              value={asOfDate}
              onChange={(e) => {
                if (e.target.value) onChangeAsOfDate(e.target.value);
              }}
              className="bg-transparent font-mono text-xs text-white focus:outline-none"
            />
            {asOfDate !== fyConfig.defaultAsOfDate && (
              <button
                type="button"
                onClick={() => onChangeAsOfDate(fyConfig.defaultAsOfDate)}
                className="cursor-pointer text-[11px] font-medium text-[#A78BFA] hover:underline"
              >
                Reset to {fyConfig.label}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Controls Grid */}
      <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-12">
        <div className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4 md:col-span-2 xl:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="cash-budget-input"
              className="text-xs font-semibold text-white"
            >
              Available Cash Before {formatShortDate(summary.fyEndDate)}
            </label>
            <span className="tabular-nums font-mono text-sm font-semibold text-[#C084FC]">
              {formatInr(availableCashBudget)}
            </span>
          </div>
          <input
            type="range"
            aria-label="Available cash budget slider"
            min={0}
            max={maxSlider}
            step={25000}
            value={Math.min(maxSlider, availableCashBudget)}
            onChange={(e) => onChangeBudget(Number(e.target.value))}
            className="mt-3 h-2 w-full cursor-pointer accent-[#7C3AED]"
          />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-[#94A3B8]">₹</span>
              <input
                id="cash-budget-input"
                type="number"
                min={0}
                step={10000}
                value={availableCashBudget}
                onChange={(e) => onChangeBudget(Math.max(0, Number(e.target.value) || 0))}
                className="tabular-nums w-36 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { val: 500000, label: "₹5L Tight" },
                { val: 1300000, label: "₹13L Moderate" },
                { val: 2500000, label: "₹25L Full" },
              ].map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  onClick={() => onChangeBudget(preset.val)}
                  className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                    availableCashBudget === preset.val
                      ? "border-[#8B5CF6]/60 bg-[#6D28D9]/30 text-white"
                      : "border-white/10 bg-white/[0.04] text-[#94A3B8] hover:text-white"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4 xl:col-span-3">
          <label
            htmlFor="tax-slab-select"
            className="block text-xs font-semibold text-white"
          >
            Corporate / Firm Tax Rate (%)
          </label>
          <select
            id="tax-slab-select"
            value={
              [25.168, 25.17, 31.2, 34.944].includes(taxSlabRate)
                ? String(taxSlabRate)
                : "custom"
            }
            onChange={(e) => {
              if (e.target.value !== "custom") {
                onChangeTaxRate(Number(e.target.value));
              }
            }}
            className="mt-2 w-full rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1.5 text-xs text-white focus:border-[#7C3AED] focus:outline-none"
          >
            <option value="25.17">25.17% — Domestic Co. (Sec. 115BAA)</option>
            <option value="25.168">25.168% — Exact Sec. 115BAA</option>
            <option value="31.2">31.20% — Partnership / LLP</option>
            <option value="34.944">34.944% — Higher Surcharge Slab</option>
            <option value="custom">Custom Rate</option>
          </select>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#94A3B8]">Custom %:</span>
            <input
              type="number"
              aria-label="Custom tax slab percentage"
              min={0}
              max={60}
              step={0.01}
              value={taxSlabRate}
              onChange={(e) =>
                onChangeTaxRate(Math.min(100, Math.max(0, Number(e.target.value) || 0)))
              }
              className="tabular-nums w-24 rounded-lg border border-white/15 bg-white/[0.06] px-2 py-1 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
            />
          </div>
        </div>

        <div className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4 xl:col-span-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="rbi-rate-input" className="text-xs font-semibold text-white">
              Sec. 16 RBI Bank Rate (%)
            </label>
            {summary.isRbiOverride ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center rounded-full bg-[#6D28D9]/25 px-2 py-0.5 text-[10px] font-semibold text-[#C4B5FD] ring-1 ring-[#8B5CF6]/40">
                  Manual Override
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setRbiDraft(null);
                    setRbiError(null);
                    onChangeRbiOverride(null);
                  }}
                  className="cursor-pointer text-[11px] font-medium text-[#A78BFA] hover:underline"
                >
                  Use Official Rate
                </button>
              </div>
            ) : summary.rateSourceUrl && summary.rateEffectiveFrom ? (
              <a
                href={summary.rateSourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#38BDF8] hover:underline"
              >
                RBI ({summary.rateEffectiveFrom})
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                Rate Unverified / Unavailable
              </span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <input
              id="rbi-rate-input"
              type="number"
              min={1}
              max={20}
              step={0.25}
              placeholder="—"
              aria-invalid={rbiError !== null}
              value={rbiDraft ?? rbiOverrideRate ?? summary.activeRbiRatePercent ?? ""}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw.trim() === "") {
                  setRbiDraft(null);
                  setRbiError(null);
                  onChangeRbiOverride(null);
                  return;
                }
                const v = Number(raw);
                if (!Number.isFinite(v) || v < 1 || v > 20) {
                  setRbiDraft(raw);
                  setRbiError("Enter a rate between 1% and 20%.");
                  return;
                }
                setRbiDraft(null);
                setRbiError(null);
                onChangeRbiOverride(v);
              }}
              onBlur={() => {
                if (rbiError !== null) {
                  setRbiDraft(null);
                  setRbiError(null);
                }
              }}
              className="tabular-nums w-24 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1.5 font-mono text-xs font-semibold text-white placeholder-[#94A3B8] focus:border-[#7C3AED] focus:outline-none"
            />
            {rbiError && (
              <p role="alert" className="w-full text-[11px] font-medium text-rose-300">
                {rbiError}
              </p>
            )}
            <div className="text-[11px] leading-snug text-[#94A3B8]">
              <div>
                3× Nominal:{" "}
                <span className="tabular-nums font-mono font-semibold text-white">
                  {summary.nominalSec16RatePercent !== null
                    ? `${summary.nominalSec16RatePercent.toFixed(2)}% p.a.`
                    : "Unavailable"}
                </span>
              </div>
              <div>
                Effective Annualized (monthly rests):{" "}
                <span className="tabular-nums font-mono font-semibold text-[#FB7185]">
                  {summary.effectiveSec16RatePercent !== null
                    ? `${summary.effectiveSec16RatePercent.toFixed(2)}% p.a.`
                    : "Unavailable"}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {asOfOutOfFy && (
        <div className="mt-4 flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-[11px] text-amber-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          <span>
            Selected As-Of date (<strong>{asOfDate}</strong>) falls outside{" "}
            <strong>{fyConfig.label}</strong> ({fyConfig.fyStart} to {fyConfig.fyEnd}).
            Verify regime and cutoff alignment before finalizing tax projections.
          </span>
        </div>
      )}

      {/* Segmented Allocation Bar */}
      <div className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-[#CBD5E1]">
            Pending Payables Allocation ({formatInr(summary.totalPayables)} total pending)
          </span>
          <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#94A3B8]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#38BDF8]" />
              Pay Now ({formatInr(payNowAmt)})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#F43F5E]" />
              Unfunded Risk ({formatInr(unfundedPrincipal)})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-[#10B981]" />
              Defer / Disputed / Exempt ({formatInr(disputedAndPendingPrincipal)})
            </span>
          </div>
        </div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-white/10">
          {summary.totalPayables > 0 && (
            <>
              <div
                style={{ width: `${pctPayNow}%` }}
                className="bg-gradient-to-r from-[#6366F1] to-[#38BDF8] transition-all duration-300"
                title={`Pay Now: ${formatInr(payNowAmt)}`}
              />
              <div
                style={{ width: `${pctUnfunded}%` }}
                className="bg-gradient-to-r from-[#EC4899] to-[#F43F5E] transition-all duration-300"
                title={`Unfunded Risk: ${formatInr(unfundedPrincipal)}`}
              />
              <div
                style={{ width: `${pctPreserved}%` }}
                className="bg-gradient-to-r from-[#10B981] to-[#34D399] transition-all duration-300"
                title={`Working Capital Preserved: ${formatInr(disputedAndPendingPrincipal)}`}
              />
            </>
          )}
        </div>
      </div>

      {/* 4 KPI Cards */}
      <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-[#94A3B8]">
            <span>Estimated Tax Impact Protected</span>
            <ShieldCheck className="h-4 w-4 shrink-0 text-[#A78BFA]" />
          </div>
          <p className="mt-2 text-[clamp(1.15rem,1.45vw,1.5rem)] font-bold tracking-tight text-white">
            <AnimatedNumber
              value={summary.estimatedTaxImpactProtected}
              formatter={formatInr}
            />
          </p>
          <p className="mt-1 text-[11px] text-[#94A3B8]">
            Timing deduction preserved by funding {formatInr(summary.cashAllocated)} (cash
            left: {formatInr(summary.cashRemaining)}).
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-[#94A3B8]">
            <span>Unfunded Tax Exposure</span>
            <AlertTriangle
              className={`h-4 w-4 shrink-0 ${
                summary.unfundedTaxExposure > 0 ? "text-[#FB7185]" : "text-emerald-400"
              }`}
            />
          </div>
          <p
            className={`mt-2 text-[clamp(1.15rem,1.45vw,1.5rem)] font-bold tracking-tight ${
              summary.unfundedTaxExposure > 0 ? "text-[#FB7185]" : "text-emerald-300"
            }`}
          >
            <AnimatedNumber value={summary.unfundedTaxExposure} formatter={formatInr} />
          </p>
          <p className="mt-1 text-[11px] text-[#94A3B8]">
            Potential tax deduction deferred to payment year if pre-
            {formatShortDate(summary.fyEndDate)} bills remain unpaid.
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-[#94A3B8]">
            <span>Working Capital Preserved</span>
            <Wallet className="h-4 w-4 shrink-0 text-[#34D399]" />
          </div>
          <p className="mt-2 text-[clamp(1.15rem,1.45vw,1.5rem)] font-bold tracking-tight text-white">
            <AnimatedNumber
              value={summary.workingCapitalPreserved}
              formatter={formatInr}
            />
          </p>
          <p className="mt-1 text-[11px] text-[#94A3B8]">
            Safe-to-defer post-FY maturities, disputed Sec. 2(b) bills, and exempt
            suppliers.
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-[#94A3B8]">
            <span>Est. Sec. 16 Compound Interest</span>
            <TrendingUp className="h-4 w-4 shrink-0 text-amber-400" />
          </div>
          <p className="mt-2 text-[clamp(1.15rem,1.45vw,1.5rem)] font-bold tracking-tight text-white">
            {summary.totalEstimatedInterestExposure !== null ? (
              <AnimatedNumber
                value={summary.totalEstimatedInterestExposure}
                formatter={formatInr}
              />
            ) : (
              <span className="text-amber-300">Unavailable</span>
            )}
          </p>
          <p className="mt-1 text-[11px] text-[#94A3B8]">
            {summary.actualAccruedInterestTotal !== null &&
            summary.projectedInterestTotal !== null ? (
              <>
                Actual accrued:{" "}
                <span className="tabular-nums font-medium text-white">
                  {formatInr(summary.actualAccruedInterestTotal)}
                </span>{" "}
                • +30d projected:{" "}
                <span className="tabular-nums font-medium text-white">
                  {formatInr(summary.projectedInterestTotal)}
                </span>
              </>
            ) : (
              "Requires a verified RBI Bank Rate or manual override."
            )}
          </p>
        </div>
      </div>

      {/* Cash-vs-Tax Scenarios + Tax Impact Breakdown Donut */}
      <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Cash-vs-Tax Scenarios</h3>
            <div className="inline-flex rounded-lg border border-white/10 bg-white/[0.04] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setScenarioView("cash")}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium ${
                  scenarioView === "cash"
                    ? "bg-[#6D28D9] text-white"
                    : "text-[#94A3B8] hover:text-white"
                }`}
              >
                Cash View
              </button>
              <button
                type="button"
                onClick={() => setScenarioView("tax")}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium ${
                  scenarioView === "tax"
                    ? "bg-[#6D28D9] text-white"
                    : "text-[#94A3B8] hover:text-white"
                }`}
              >
                Tax View
              </button>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-[#8B5CF6]/45 bg-[#6D28D9]/15 p-3.5">
              <div className="flex items-center justify-between text-xs font-semibold text-white">
                <span>Pay Now</span>
                <CheckCircle2 className="h-3.5 w-3.5 text-[#C084FC]" />
              </div>
              <div className="mt-2 text-[11px] text-[#CBD5E1]">
                {scenarioView === "cash" ? "Cash Outflow" : "Tax Impact Protected"}
              </div>
              <div className="tabular-nums mt-0.5 text-sm font-bold text-white">
                {formatInr(
                  scenarioView === "cash"
                    ? summary.cashAllocated
                    : summary.estimatedTaxImpactProtected
                )}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5">
              <div className="text-xs font-semibold text-white">Unfunded Risk</div>
              <div className="mt-2 text-[11px] text-[#94A3B8]">
                {scenarioView === "cash" ? "Unfunded Principal" : "Deferred Deduction"}
              </div>
              <div className="tabular-nums mt-0.5 text-sm font-bold text-[#FB7185]">
                {formatInr(
                  scenarioView === "cash"
                    ? unfundedPrincipal
                    : summary.unfundedTaxExposure
                )}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5">
              <div className="text-xs font-semibold text-white">
                Defer / Dispute / Exempt
              </div>
              <div className="mt-2 text-[11px] text-[#94A3B8]">
                {scenarioView === "cash"
                  ? "Working Capital Kept"
                  : "Sec. 16 Interest Risk"}
              </div>
              <div className="tabular-nums mt-0.5 text-sm font-bold text-[#34D399]">
                {scenarioView === "cash"
                  ? formatInr(summary.workingCapitalPreserved)
                  : summary.totalEstimatedInterestExposure !== null
                    ? formatInr(summary.totalEstimatedInterestExposure)
                    : "Unavailable"}
              </div>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 lg:col-span-5">
          <h3 className="text-sm font-semibold text-white">Tax Impact Breakdown</h3>
          {summary.estimatedTaxImpactProtected +
            summary.unfundedTaxExposure +
            interestForDonut <=
          0 ? (
            <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.02] px-3 py-5 text-center text-xs text-[#94A3B8]">
              No tax impact modeled yet (₹0 payables in workspace).
            </div>
          ) : (
            <div className="mt-3 flex items-center gap-5">
              <svg viewBox="0 0 100 100" className="h-24 w-24 shrink-0">
                <circle
                  cx="50"
                  cy="50"
                  r={r}
                  fill="none"
                  stroke="rgba(255,255,255,0.08)"
                  strokeWidth="12"
                />
                {arcProtected > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r={r}
                    fill="none"
                    stroke="#A855F7"
                    strokeWidth="12"
                    strokeDasharray={`${arcProtected} ${circ}`}
                    transform="rotate(-90 50 50)"
                  />
                )}
                {arcUnfunded > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r={r}
                    fill="none"
                    stroke="#F43F5E"
                    strokeWidth="12"
                    strokeDasharray={`${arcUnfunded} ${circ}`}
                    strokeDashoffset={-arcProtected}
                    transform="rotate(-90 50 50)"
                  />
                )}
                {arcInterest > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r={r}
                    fill="none"
                    stroke="#38BDF8"
                    strokeWidth="12"
                    strokeDasharray={`${arcInterest} ${circ}`}
                    strokeDashoffset={-(arcProtected + arcUnfunded)}
                    transform="rotate(-90 50 50)"
                  />
                )}
              </svg>
              <div className="space-y-1.5 text-[11px]">
                <div className="flex items-center gap-2 text-[#CBD5E1]">
                  <span className="h-2 w-2 rounded-full bg-[#A855F7]" />
                  <span>Protected: {formatInr(summary.estimatedTaxImpactProtected)}</span>
                </div>
                <div className="flex items-center gap-2 text-[#CBD5E1]">
                  <span className="h-2 w-2 rounded-full bg-[#F43F5E]" />
                  <span>Unfunded: {formatInr(summary.unfundedTaxExposure)}</span>
                </div>
                <div className="flex items-center gap-2 text-[#CBD5E1]">
                  <span className="h-2 w-2 rounded-full bg-[#38BDF8]" />
                  <span>
                    Sec. 16 Interest:{" "}
                    {summary.totalEstimatedInterestExposure !== null
                      ? formatInr(summary.totalEstimatedInterestExposure)
                      : "Unavailable"}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="mt-4 flex items-start gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[11px] text-[#94A3B8]">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#A78BFA]" />
        <span>
          <strong className="text-white">Compliance Note:</strong> Tax figures represent
          timing deferral under{" "}
          {taxRegime === "ITA_1961_43BH" ? "Sec. 43B(h)" : "Sec. 37(2)(g) & Sec. 37(3)"}{" "}
          (not permanent loss), whereas Sec. 16 compound interest is{" "}
          <strong className="text-white">permanently disallowed under Sec. 23</strong> and
          is an estimate subject to MSEFC review.
          {isSandboxActive ? " Sandbox data is synthetic." : ""}
        </span>
      </div>
    </section>
  );
}
