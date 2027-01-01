import { isConfirmedDuplicate } from "./invoicePolicy.ts";
import { CalculationInputError } from "./parserTypes.ts";
import { computeInvoiceBalance, getAsOfPaidDate } from "./paymentLedger.ts";
import type {
  AllocationCategory,
  InterestBreakdown,
  Invoice,
  InvoiceAllocation,
  RbiBankRate,
  RbiRateStatus,
  TaxRegime,
} from "./types";

function assertPositiveInvoicePrincipal(rawAmount: unknown): number {
  if (
    rawAmount === null ||
    rawAmount === undefined ||
    (typeof rawAmount === "string" && rawAmount.trim() === "")
  ) {
    throw new CalculationInputError(
      "INVALID_PRINCIPAL",
      "Invoice principal is missing; ordinary invoice amount must be > 0."
    );
  }
  const amount = typeof rawAmount === "number" ? rawAmount : Number(rawAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CalculationInputError(
      "INVALID_PRINCIPAL",
      "Invalid invoice principal: ordinary invoice amount must be a finite positive number (> 0)."
    );
  }
  return amount;
}

export const DEFAULT_DEMO_AS_OF_DATE = "2027-03-23";

export function addDaysIso(isoDate: string, days: number): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function diffDaysIso(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86400000);
}

export function getFyEndDate(asOfDate: string): string {
  const year = Number(asOfDate.slice(0, 4));
  const month = Number(asOfDate.slice(5, 7));
  const fyEndYear = month >= 4 ? year + 1 : year;
  return `${fyEndYear}-03-31`;
}

export interface ResolvedRbiBankRate {
  status: RbiRateStatus;
  ratePercent: number | null;
  effectiveFrom: string | null;
  sourceUrl: string | null;
  isOverride: boolean;
}

export function resolveRbiBankRate(
  rates: RbiBankRate[],
  asOfDate: string,
  overrideRate: number | null
): ResolvedRbiBankRate {
  if (overrideRate !== null && Number.isFinite(overrideRate) && overrideRate > 0) {
    return {
      status: "override",
      ratePercent: overrideRate,
      effectiveFrom: null,
      sourceUrl: "Manual Scenario Override",
      isOverride: true,
    };
  }

  // AUD-M-02 / R3-M-01: Strictly select only VERIFIED rates whose effective window
  // covers `asOfDate`. Return explicit `status: "unavailable"` with `ratePercent: null`
  // when no verified rate applies — never a misleading 0 sentinel or stale fallback.
  const match = [...rates]
    .filter(
      (r) =>
        r.verification_status === "VERIFIED" &&
        Number.isFinite(Number(r.rate_percent)) &&
        Number(r.rate_percent) > 0 &&
        r.effective_from <= asOfDate &&
        (r.effective_to === null || r.effective_to >= asOfDate)
    )
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];

  if (!match) {
    return {
      status: "unavailable",
      ratePercent: null,
      effectiveFrom: null,
      sourceUrl: null,
      isOverride: false,
    };
  }

  return {
    status: "verified",
    ratePercent: Number(match.rate_percent),
    effectiveFrom: match.effective_from,
    sourceUrl: match.source_url,
    isOverride: false,
  };
}

// Scenario convention v1: effective payments at start of day, 30-day rests,
// nominal annual / 360. Capitalize only at a rest, round half-up to paise.
// Stop on a settled principal while retaining accrued interest.
// AUD-FIN-01: When `cutoffDate` is provided and `includeScheduledFuturePayments`
// is false (the default), payments and reversals strictly after `cutoffDate`
// are excluded so future-dated settlements never silently reduce historical
// accrual or default projected interest.
function datedAccrual(
  invoice: Invoice,
  days: number,
  annualPercent: number,
  cutoffDate?: string,
  includeScheduledFuturePayments = false
): number {
  const start = invoice.interest_commencement_date!;
  const changes = new Map<number, number>();
  const add = (date: string, paise: number) => {
    const day = Math.max(0, diffDaysIso(start, date));
    changes.set(day, (changes.get(day) ?? 0) + paise);
  };
  const respectCutoff = Boolean(cutoffDate) && !includeScheduledFuturePayments;
  const rows = invoice.payments ?? [];
  for (const row of rows) {
    if (respectCutoff && row.payment_date > cutoffDate!) {
      continue;
    }
    if (row.status === "Confirmed" || (row.status === "Reversed" && row.reversed_on)) {
      const value = Math.round(Number(row.amount) * 100);
      add(row.payment_date, -value);
      if (row.status === "Reversed" && row.reversed_on) {
        if (!respectCutoff || row.reversed_on <= cutoffDate!) {
          add(row.reversed_on, value);
        }
      }
    }
  }
  if (!rows.length && invoice.paid_date) {
    if (!respectCutoff || invoice.paid_date <= cutoffDate!) {
      add(
        invoice.paid_date,
        -Math.round(Number(invoice.paid_amount || invoice.amount) * 100)
      );
    }
  }
  let principal = BigInt(Math.round(Number(invoice.amount) * 100));
  let capitalized = 0n;
  let numerator = 0n;
  const denominator = 360000000n; // annual percent in ten-thousandths, 360 days, percent to fraction
  const rate = BigInt(Math.round(annualPercent * 10000));
  const boundaries = new Set([
    0,
    days,
    ...Array.from(changes.keys()).filter((day) => day < days),
  ]);
  for (let rest = 30; rest < days; rest += 30) boundaries.add(rest);
  const ordered = [...boundaries].sort((a, b) => a - b);
  for (let n = 0; n + 1 < ordered.length; n++) {
    const day = ordered[n];
    if (day && day % 30 === 0) {
      capitalized += (numerator + denominator / 2n) / denominator;
      numerator = 0n;
    }
    principal += BigInt(changes.get(day) ?? 0);
    if (principal > 0n)
      numerator += (principal + capitalized) * rate * BigInt(ordered[n + 1] - day);
  }
  return Number(capitalized + (numerator + denominator / 2n) / denominator) / 100;
}

export function computeSection16Interest(params: {
  invoice: Invoice;
  rbiRates: RbiBankRate[];
  rbiOverrideRate: number | null;
  asOfDate: string;
  includeScheduledFuturePayments?: boolean;
}): InterestBreakdown {
  const {
    invoice,
    rbiRates,
    rbiOverrideRate,
    asOfDate,
    includeScheduledFuturePayments = false,
  } = params;
  assertPositiveInvoicePrincipal(invoice.amount);
  const rateAnchorDate = invoice.interest_commencement_date ?? asOfDate;
  const resolved = resolveRbiBankRate(rbiRates, rateAnchorDate, rbiOverrideRate);

  const hasRate = resolved.status !== "unavailable" && resolved.ratePercent !== null;
  const nominalAnnual = hasRate ? Number((resolved.ratePercent! * 3).toFixed(4)) : null;
  const effectiveAnnual =
    nominalAnnual !== null
      ? Number(((Math.pow(1 + nominalAnnual / 100 / 12, 12) - 1) * 100).toFixed(4))
      : null;

  if (isConfirmedDuplicate(invoice)) {
    return {
      actualAccruedInterest: hasRate ? 0 : null,
      projectedInterest: hasRate ? 0 : null,
      totalEstimatedInterest: hasRate ? 0 : null,
      nominalAnnualRatePercent: nominalAnnual,
      effectiveAnnualizedRatePercent: effectiveAnnual,
      activeRbiRatePercent: resolved.ratePercent,
      rateStatus: resolved.status,
      rateEffectiveFrom: resolved.effectiveFrom,
      rateSourceUrl: resolved.sourceUrl,
      isOverride: resolved.isOverride,
      daysOverdue: 0,
    };
  }

  const tier = invoice.vendor?.enterprise_tier;
  const activity = invoice.vendor?.activity_type;
  const isMseSec16Covered =
    invoice.vendor?.is_43bh_eligible === true ||
    ((tier === "Micro" || tier === "Small") &&
      (activity === "Manufacturing" || activity === "Service") &&
      invoice.vendor?.supplier_eligibility_status !== "Not_Eligible");

  if (!isMseSec16Covered || !invoice.interest_commencement_date) {
    return {
      actualAccruedInterest: hasRate ? 0 : null,
      projectedInterest: hasRate ? 0 : null,
      totalEstimatedInterest: hasRate ? 0 : null,
      nominalAnnualRatePercent: nominalAnnual,
      effectiveAnnualizedRatePercent: effectiveAnnual,
      activeRbiRatePercent: resolved.ratePercent,
      rateStatus: resolved.status,
      rateEffectiveFrom: resolved.effectiveFrom,
      rateSourceUrl: resolved.sourceUrl,
      isOverride: resolved.isOverride,
      daysOverdue: 0,
    };
  }

  // DEF-03 / ARB-H1: Evaluate settlement strictly as of `asOfDate` so a future payment
  // never hides an invoice's historical overdue/projection status on an earlier cutoff.
  const balanceAsOf = computeInvoiceBalance(invoice, invoice.payments, asOfDate);
  const asOfPaid = getAsOfPaidDate(invoice, invoice.payments, asOfDate);
  const actualEndDate =
    balanceAsOf.isFullyPaid && asOfPaid && asOfPaid < asOfDate ? asOfPaid : asOfDate;
  const actualDays = Math.max(
    0,
    diffDaysIso(invoice.interest_commencement_date, actualEndDate) +
      (actualEndDate >= invoice.interest_commencement_date ? 1 : 0)
  );
  const horizonEnd = addDaysIso(asOfDate, 30);
  const isUnpaidPending =
    invoice.status !== "Disputed" && balanceAsOf.outstandingAmount > 0;
  const horizonDays = isUnpaidPending
    ? Math.max(
        0,
        diffDaysIso(invoice.interest_commencement_date, horizonEnd) +
          (horizonEnd >= invoice.interest_commencement_date ? 1 : 0)
      )
    : 0;

  // R3-M-01: Never compute or report ₹0 interest when no verified/override RBI rate exists
  // for an overdue accrual period (or a pending projection window with > 0 days).
  if (!hasRate || nominalAnnual === null) {
    const actualUnavailable = actualDays > 0;
    const projectedUnavailable = isUnpaidPending && horizonDays > 0;
    return {
      actualAccruedInterest: actualUnavailable ? null : 0,
      projectedInterest: projectedUnavailable ? null : 0,
      totalEstimatedInterest: actualUnavailable || projectedUnavailable ? null : 0,
      nominalAnnualRatePercent: null,
      effectiveAnnualizedRatePercent: null,
      activeRbiRatePercent: null,
      rateStatus: "unavailable",
      rateEffectiveFrom: null,
      rateSourceUrl: null,
      isOverride: false,
      daysOverdue: actualDays,
    };
  }

  // Historical accrual strictly excludes events after `asOfDate`.
  const actualAccrued = datedAccrual(invoice, actualDays, nominalAnnual, asOfDate, false);

  let projectedOnly = 0;
  if (isUnpaidPending) {
    // Default projection excludes future-dated confirmed payments/reversals after
    // `asOfDate` unless explicitly opted into a scheduled-payment scenario.
    const totalHorizonInterest = datedAccrual(
      invoice,
      horizonDays,
      nominalAnnual,
      asOfDate,
      includeScheduledFuturePayments
    );
    projectedOnly = Math.max(
      0,
      Math.round((totalHorizonInterest - actualAccrued) * 100) / 100
    );
  }

  return {
    actualAccruedInterest: actualAccrued,
    projectedInterest: projectedOnly,
    totalEstimatedInterest: Math.round((actualAccrued + projectedOnly) * 100) / 100,
    nominalAnnualRatePercent: nominalAnnual,
    effectiveAnnualizedRatePercent: effectiveAnnual,
    activeRbiRatePercent: resolved.ratePercent,
    rateStatus: resolved.status,
    rateEffectiveFrom: resolved.effectiveFrom,
    rateSourceUrl: resolved.sourceUrl,
    isOverride: resolved.isOverride,
    daysOverdue: actualDays,
  };
}

interface KnapsackItem {
  index: number;
  id: string;
  amount: number;
  taxImpact: number;
  deadline: string;
}

function isBetterSubset(
  candTax: number,
  candIndices: number[],
  bestTax: number,
  bestIndices: number[],
  items: KnapsackItem[]
): boolean {
  const taxDiff = candTax - bestTax;
  if (Math.abs(taxDiff) > 0.01) {
    return taxDiff > 0;
  }

  // Tie-break 1: earliest statutory deadlines
  const candDeadlines = candIndices.map((i) => items[i].deadline).sort();
  const bestDeadlines = bestIndices.map((i) => items[i].deadline).sort();
  const minLen = Math.min(candDeadlines.length, bestDeadlines.length);
  for (let i = 0; i < minLen; i++) {
    if (candDeadlines[i] !== bestDeadlines[i]) {
      return candDeadlines[i] < bestDeadlines[i];
    }
  }

  // Tie-break 2: smaller individual invoice amounts / total cash used
  const candSpend = candIndices.reduce((s, i) => s + items[i].amount, 0);
  const bestSpend = bestIndices.reduce((s, i) => s + items[i].amount, 0);
  if (Math.abs(candSpend - bestSpend) > 0.01) {
    return candSpend < bestSpend;
  }
  return candIndices.length > bestIndices.length;
}

/**
 * Exact 0/1 Knapsack solver (branch-and-bound for N <= 25, scaled DP fallback for N > 25).
 * Never splits an invoice across partial payments.
 */
export function solveZeroOneKnapsack(
  candidates: Array<{ id: string; amount: number; taxImpact: number; deadline: string }>,
  budget: number
): Set<string> {
  for (const c of candidates) {
    assertPositiveInvoicePrincipal(c.amount);
  }
  if (budget <= 0 || candidates.length === 0) return new Set();

  const items: KnapsackItem[] = [...candidates]
    .filter((c) => c.amount > 0 && c.amount <= budget)
    .sort((a, b) => {
      if (a.deadline !== b.deadline) return a.deadline.localeCompare(b.deadline);
      if (a.amount !== b.amount) return a.amount - b.amount;
      return a.id.localeCompare(b.id);
    })
    .map((c, idx) => ({ ...c, index: idx }));

  if (items.length === 0) return new Set();

  if (items.length <= 25) {
    const n = items.length;
    const suffixTax = new Array<number>(n + 1).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      suffixTax[i] = suffixTax[i + 1] + items[i].taxImpact;
    }

    let bestTax = -1;
    let bestIndices: number[] = [];
    const current: number[] = [];
    let visited = 0;
    const MAX_NODES = 1500000;

    const dfs = (idx: number, remBudget: number, curTax: number) => {
      visited++;
      if (visited > MAX_NODES) return;

      if (curTax + suffixTax[idx] < bestTax - 0.01) {
        return;
      }

      if (idx === n) {
        if (bestTax < 0 || isBetterSubset(curTax, current, bestTax, bestIndices, items)) {
          bestTax = curTax;
          bestIndices = [...current];
        }
        return;
      }

      const item = items[idx];
      if (item.amount <= remBudget + 1e-6) {
        current.push(idx);
        dfs(idx + 1, remBudget - item.amount, curTax + item.taxImpact);
        current.pop();
      }
      dfs(idx + 1, remBudget, curTax);
    };

    dfs(0, budget, 0);
    return new Set(bestIndices.map((i) => items[i].id));
  }

  // Scaled 0/1 DP fallback for large sets (N > 25)
  const unit = Math.max(100, Math.ceil(budget / 5000));
  const cap = Math.floor(budget / unit);
  const dp = new Float64Array(cap + 1);
  const keep: Uint8Array[] = items.map(() => new Uint8Array(cap + 1));

  for (let i = 0; i < items.length; i++) {
    const w = Math.ceil(items[i].amount / unit);
    const v = items[i].taxImpact;
    if (w > cap) continue;
    for (let c = cap; c >= w; c--) {
      if (dp[c - w] + v > dp[c]) {
        dp[c] = dp[c - w] + v;
        keep[i][c] = 1;
      }
    }
  }

  const chosen = new Set<string>();
  let rem = cap;
  for (let i = items.length - 1; i >= 0; i--) {
    const w = Math.ceil(items[i].amount / unit);
    if (w <= rem && keep[i][rem] === 1) {
      chosen.add(items[i].id);
      rem -= w;
    }
  }
  return chosen;
}

export interface ArbitrageSummary {
  allocations: Record<string, InvoiceAllocation>;
  fyEndDate: string;
  taxRegime: TaxRegime;
  totalPayables: number;
  cashAllocated: number;
  cashRemaining: number;
  unfundedPrincipal: number;
  estimatedTaxImpactProtected: number;
  unfundedTaxExposure: number;
  workingCapitalPreserved: number;
  actualAccruedInterestTotal: number | null;
  projectedInterestTotal: number | null;
  totalEstimatedInterestExposure: number | null;
  rateStatus: RbiRateStatus;
  activeRbiRatePercent: number | null;
  nominalSec16RatePercent: number | null;
  effectiveSec16RatePercent: number | null;
  rateEffectiveFrom: string | null;
  rateSourceUrl: string | null;
  isRbiOverride: boolean;
}

export function runLiquidityArbitrage(params: {
  invoices: Invoice[];
  availableCashBudget: number;
  taxSlabRate: number;
  taxRegime: TaxRegime;
  rbiRates: RbiBankRate[];
  rbiOverrideRate: number | null;
  asOfDate?: string;
  includeScheduledFuturePayments?: boolean;
}): ArbitrageSummary {
  const asOfDate = params.asOfDate ?? DEFAULT_DEMO_AS_OF_DATE;
  const fyEndDate = getFyEndDate(asOfDate);
  const taxFactor = Math.max(0, params.taxSlabRate) / 100;
  const regimeProvision =
    params.taxRegime === "ITA_1961_43BH" ? "Sec. 43B(h)" : "Sec. 37(2)(g)";

  const preFyEligible: Array<{
    id: string;
    amount: number;
    taxImpact: number;
    deadline: string;
  }> = [];

  for (const inv of params.invoices) {
    assertPositiveInvoicePrincipal(inv.amount);
    if (isConfirmedDuplicate(inv)) {
      continue;
    }
    const outstanding = computeInvoiceBalance(
      inv,
      inv.payments,
      asOfDate
    ).outstandingAmount;
    if (
      inv.status !== "Disputed" &&
      outstanding > 0 &&
      inv.vendor?.is_43bh_eligible === true &&
      inv.final_statutory_payment_deadline &&
      inv.final_statutory_payment_deadline <= fyEndDate
    ) {
      preFyEligible.push({
        id: inv.id,
        amount: outstanding,
        taxImpact: Math.round(outstanding * taxFactor * 100) / 100,
        deadline: inv.final_statutory_payment_deadline,
      });
    }
  }

  const fundedIds = solveZeroOneKnapsack(
    preFyEligible,
    Math.max(0, params.availableCashBudget)
  );

  const allocations: Record<string, InvoiceAllocation> = {};
  let totalPayables = 0;
  let cashAllocated = 0;
  let unfundedPrincipal = 0;
  let estimatedTaxImpactProtected = 0;
  let unfundedTaxExposure = 0;
  let workingCapitalPreserved = 0;
  let actualAccruedInterestTotal = 0;
  let projectedInterestTotal = 0;
  let actualInterestUnavailable = false;
  let projectedInterestUnavailable = false;

  for (const inv of params.invoices) {
    assertPositiveInvoicePrincipal(inv.amount);
    const interest = computeSection16Interest({
      invoice: inv,
      rbiRates: params.rbiRates,
      rbiOverrideRate: params.rbiOverrideRate,
      asOfDate,
      includeScheduledFuturePayments: params.includeScheduledFuturePayments,
    });

    if (isConfirmedDuplicate(inv)) {
      allocations[inv.id] = {
        invoiceId: inv.id,
        category: "Duplicate",
        reason:
          "Confirmed duplicate invoice; excluded from payable & tax exposure totals.",
        estimatedTaxImpact: 0,
        interest,
        funded: false,
      };
      continue;
    }

    const outstanding = computeInvoiceBalance(
      inv,
      inv.payments,
      asOfDate
    ).outstandingAmount;
    if (outstanding > 0) {
      totalPayables += outstanding;
    }

    if (interest.actualAccruedInterest === null) {
      actualInterestUnavailable = true;
    } else {
      actualAccruedInterestTotal += interest.actualAccruedInterest;
    }
    if (interest.projectedInterest === null) {
      projectedInterestUnavailable = true;
    } else {
      projectedInterestTotal += interest.projectedInterest;
    }

    const taxImpact = Math.round(outstanding * taxFactor * 100) / 100;
    let category: AllocationCategory;
    let reason: string;
    let funded = false;

    if (outstanding <= 0) {
      const asOfPaidDate = getAsOfPaidDate(inv, inv.payments, asOfDate);
      category = "Paid";
      reason = `Settled on ${asOfPaidDate ?? "recorded date"}. Deduction preserved in year of actual payment.`;
    } else if (inv.status === "Disputed") {
      category = "Disputed";
      reason =
        "Timely Sec. 2(b) written defect objection pending supplier removal; statutory clock paused.";
      workingCapitalPreserved += outstanding;
    } else {
      const eligibility = inv.vendor?.supplier_eligibility_status;
      if (eligibility === "Not_Eligible") {
        category = "Exempt";
        reason =
          inv.vendor?.eligibility_reason ??
          `Exempt from ${regimeProvision}; settle per commercial terms to preserve FY-end cash.`;
        workingCapitalPreserved += outstanding;
      } else if (
        eligibility === "Pending_Verification" ||
        eligibility === "Historical_Status_Review" ||
        !inv.vendor?.is_43bh_eligible
      ) {
        category = "Pending Verification";
        reason =
          inv.vendor?.eligibility_reason ??
          "Udyam verification or historical status check required before allocating scarce cash.";
        workingCapitalPreserved += outstanding;
      } else if (
        inv.final_statutory_payment_deadline &&
        inv.final_statutory_payment_deadline > fyEndDate
      ) {
        category = "Safe to Defer";
        reason = `Statutory deadline ${inv.final_statutory_payment_deadline} falls after ${fyEndDate}; paying on time in April/May preserves ${regimeProvision} deduction.`;
        workingCapitalPreserved += outstanding;
      } else if (fundedIds.has(inv.id)) {
        category = "Pay Now";
        reason = `Selected by 0/1 Knapsack: protects ${regimeProvision} deduction before ${inv.final_statutory_payment_deadline} (${fyEndDate} cutoff).`;
        funded = true;
        cashAllocated += outstanding;
        estimatedTaxImpactProtected += taxImpact;
      } else {
        category = "Unfunded Risk";
        reason = `Insufficient cash budget before ${fyEndDate}; unpaid past ${inv.final_statutory_payment_deadline} defers deduction under ${regimeProvision}.`;
        unfundedPrincipal += outstanding;
        unfundedTaxExposure += taxImpact;
      }
    }

    allocations[inv.id] = {
      invoiceId: inv.id,
      category,
      reason,
      estimatedTaxImpact:
        category === "Exempt" ||
        category === "Paid" ||
        category === "Safe to Defer" ||
        category === "Pending Verification" ||
        category === "Disputed"
          ? 0
          : taxImpact,
      interest,
      funded,
    };
  }

  const activeRate = resolveRbiBankRate(
    params.rbiRates,
    asOfDate,
    params.rbiOverrideRate
  );
  const hasActiveRate =
    activeRate.status !== "unavailable" && activeRate.ratePercent !== null;
  const nominalRate = hasActiveRate
    ? Number((activeRate.ratePercent! * 3).toFixed(4))
    : null;
  const effectiveRate =
    nominalRate !== null
      ? Number(((Math.pow(1 + nominalRate / 100 / 12, 12) - 1) * 100).toFixed(4))
      : null;
  // DEF-03: Only mark portfolio totals unavailable when an invoice actually
  // requires a rate that is missing (or when the portfolio is empty and no active
  // rate exists for asOfDate). Do not wipe valid invoice-anchor accrued totals
  // merely because asOfDate itself lacks a rate.
  const emptyWithoutRate = params.invoices.length === 0 && !hasActiveRate;
  const resolvedActualTotal =
    actualInterestUnavailable || emptyWithoutRate
      ? null
      : Math.round(actualAccruedInterestTotal * 100) / 100;
  const resolvedProjectedTotal =
    projectedInterestUnavailable || emptyWithoutRate
      ? null
      : Math.round(projectedInterestTotal * 100) / 100;
  const resolvedExposureTotal =
    resolvedActualTotal === null || resolvedProjectedTotal === null
      ? null
      : Math.round((resolvedActualTotal + resolvedProjectedTotal) * 100) / 100;

  return {
    allocations,
    fyEndDate,
    taxRegime: params.taxRegime,
    totalPayables: Math.round(totalPayables * 100) / 100,
    cashAllocated: Math.round(cashAllocated * 100) / 100,
    cashRemaining: Math.max(
      0,
      Math.round((params.availableCashBudget - cashAllocated) * 100) / 100
    ),
    unfundedPrincipal: Math.round(unfundedPrincipal * 100) / 100,
    estimatedTaxImpactProtected: Math.round(estimatedTaxImpactProtected * 100) / 100,
    unfundedTaxExposure: Math.round(unfundedTaxExposure * 100) / 100,
    workingCapitalPreserved: Math.round(workingCapitalPreserved * 100) / 100,
    actualAccruedInterestTotal: resolvedActualTotal,
    projectedInterestTotal: resolvedProjectedTotal,
    totalEstimatedInterestExposure: resolvedExposureTotal,
    rateStatus: activeRate.status,
    activeRbiRatePercent: activeRate.ratePercent,
    nominalSec16RatePercent: nominalRate,
    effectiveSec16RatePercent: effectiveRate,
    rateEffectiveFrom: activeRate.effectiveFrom,
    rateSourceUrl: activeRate.sourceUrl,
    isRbiOverride: activeRate.isOverride,
  };
}
