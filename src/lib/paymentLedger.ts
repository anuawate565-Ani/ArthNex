import { diffDaysIso } from "./arbitrage.ts";
import { parseDateStructured } from "./dateParser.ts";
import { isActiveFinancialInvoice, isConfirmedDuplicate } from "./invoicePolicy.ts";
import type { Invoice, InvoicePayment, PaymentMode } from "./types.ts";

export interface InvoiceBalanceSummary {
  historyIncomplete: boolean;
  totalAmount: number;
  confirmedPaid: number;
  pendingPayments: number;
  outstandingAmount: number;
  isFullyPaid: boolean;
  isPartiallyPaid: boolean;
}

export interface MonthlyCashflowPoint {
  monthKey: string;
  label: string;
  scheduledPayables: number;
  paidAmount: number;
  overdueAmount: number;
}

export interface PortfolioCashSummary {
  totalBilled: number;
  totalConfirmedPaid: number;
  totalOutstanding: number;
  overdueAmount: number;
  overdueCount: number;
  partiallyPaidCount: number;
  paidCount: number;
  pendingCount: number;
  disputedCount: number;
  monthlySeries: MonthlyCashflowPoint[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function paymentActiveOn(payment: InvoicePayment, cutoff: string): boolean {
  return (
    payment.payment_date <= cutoff &&
    (payment.status === "Confirmed" ||
      (payment.status === "Reversed" &&
        !!payment.reversed_on &&
        payment.reversed_on > cutoff))
  );
}

export function computeInvoiceBalance(
  invoice: Pick<Invoice, "amount" | "status" | "paid_amount"> & {
    paid_date?: string | null;
  },
  payments?: InvoicePayment[],
  cutoff?: string
): InvoiceBalanceSummary {
  const totalAmount = Math.max(0, round2(Number(invoice.amount) || 0));

  let confirmedPaid = 0;
  let pendingPayments = 0;

  if (payments && payments.length > 0) {
    for (const p of payments) {
      const amt = Math.max(0, Number(p.amount) || 0);
      if (cutoff && p.payment_date > cutoff) continue;
      if (cutoff ? paymentActiveOn(p, cutoff) : p.status === "Confirmed")
        confirmedPaid += amt;
      else if (p.status === "Pending") pendingPayments += amt;
    }
  } else if (cutoff && invoice.paid_date && invoice.paid_date > cutoff) {
    confirmedPaid = 0;
  } else if (typeof invoice.paid_amount === "number" && invoice.paid_amount > 0) {
    confirmedPaid = invoice.paid_amount;
  } else if (invoice.status === "Paid") {
    confirmedPaid = totalAmount;
  }

  confirmedPaid = round2(Math.min(totalAmount, confirmedPaid));
  pendingPayments = round2(pendingPayments);
  const outstandingAmount =
    !cutoff && invoice.status === "Paid"
      ? 0
      : round2(Math.max(0, totalAmount - confirmedPaid));

  // FIN-003: Legacy aggregate paid_amount without dated payment rows cannot prove
  // when partial payments occurred. Never treat undated or partial summary-only
  // payments as complete historical evidence.
  const isLegacyNoRows = !payments || payments.length === 0;
  const legacyPartialUnverified =
    isLegacyNoRows && confirmedPaid > 0 && confirmedPaid < totalAmount;
  const legacyNoDate =
    isLegacyNoRows &&
    !invoice.paid_date &&
    (confirmedPaid > 0 || invoice.status === "Paid");
  const missingReversalDate = Boolean(
    payments?.some((p) => p.status === "Reversed" && !p.reversed_on)
  );

  return {
    historyIncomplete: Boolean(
      legacyNoDate || legacyPartialUnverified || missingReversalDate
    ),
    totalAmount,
    confirmedPaid,
    pendingPayments,
    outstandingAmount,
    isFullyPaid: outstandingAmount === 0 && totalAmount > 0,
    isPartiallyPaid: confirmedPaid > 0 && outstandingAmount > 0,
  };
}

/**
 * Returns the latest active payment date on or before `cutoff` when the invoice
 * is fully paid as of that cutoff. Never leaks a future `paid_date > cutoff`.
 */
export function getAsOfPaidDate(
  invoice: Pick<Invoice, "amount" | "status" | "paid_amount"> & {
    paid_date?: string | null;
  },
  payments?: InvoicePayment[],
  cutoff?: string
): string | null {
  const bal = computeInvoiceBalance(invoice, payments, cutoff);
  if (!bal.isFullyPaid) return null;
  if (payments && payments.length > 0) {
    const activeDates = payments
      .filter((p) => (cutoff ? paymentActiveOn(p, cutoff) : p.status === "Confirmed"))
      .map((p) => p.payment_date)
      .filter((d): d is string => Boolean(d))
      .sort();
    return activeDates.at(-1) ?? null;
  }
  if (!invoice.paid_date) return null;
  if (cutoff && invoice.paid_date > cutoff) return null;
  return invoice.paid_date;
}

export type HistoricalInvoiceStatus = "Paid" | "Partial" | "Disputed" | "Pending";

/**
 * Resolves an invoice's effective status as of an optional historical `cutoff` date
 * without mutating the persisted `invoice.status`. Prevents contradictory outputs
 * such as "Paid: ₹0 / Outstanding: ₹10,00,000 / Status: Paid".
 */
export function resolveHistoricalInvoiceStatus(
  invoice: Pick<Invoice, "amount" | "status" | "paid_amount"> & {
    paid_date?: string | null;
  },
  payments?: InvoicePayment[],
  cutoff?: string
): HistoricalInvoiceStatus {
  const bal = computeInvoiceBalance(invoice, payments, cutoff);
  if (bal.isFullyPaid) return "Paid";
  if (bal.isPartiallyPaid) return "Partial";
  if (invoice.status === "Disputed") return "Disputed";
  return "Pending";
}

export interface InvoiceDisplayBalanceSummary extends InvoiceBalanceSummary {
  historicalBalance: number;
  eligibleOutstandingAmount: number;
  historicalStatus: HistoricalInvoiceStatus;
  isConfirmedDuplicate: boolean;
}

/**
 * Canonical UI & audit display balance helper (L-03 / AUD-ARB-01 / AUD-ARB-02).
 * Explicitly separates:
 * - `totalAmount`: original invoice principal
 * - `confirmedPaid`: historical confirmed payments effective as of `cutoff`
 * - `historicalBalance`: accounting balance (principal - confirmedPaid)
 * - `eligibleOutstandingAmount`: active payable balance (ALWAYS 0 for confirmed_duplicate)
 * - `historicalStatus`: balance-derived status effective as of `cutoff`
 */
export function computeInvoiceDisplayBalances(
  invoice: Pick<Invoice, "amount" | "status" | "paid_amount" | "duplicate_status"> & {
    paid_date?: string | null;
  },
  payments?: InvoicePayment[],
  cutoff?: string
): InvoiceDisplayBalanceSummary {
  const base = computeInvoiceBalance(invoice, payments, cutoff);
  const dup = isConfirmedDuplicate(invoice);
  const historicalStatus: HistoricalInvoiceStatus = base.isFullyPaid
    ? "Paid"
    : base.isPartiallyPaid
      ? "Partial"
      : invoice.status === "Disputed"
        ? "Disputed"
        : "Pending";
  return {
    ...base,
    historicalBalance: base.outstandingAmount,
    eligibleOutstandingAmount: dup ? 0 : base.outstandingAmount,
    historicalStatus,
    isConfirmedDuplicate: dup,
  };
}

export function validateNewPaymentInput(params: {
  invoiceAmount: number;
  confirmedPaidAmount: number;
  paymentAmount: string;
  paymentDate: string;
  paymentMode: PaymentMode;
  referenceNumber?: string;
}):
  | {
      ok: true;
      amount: number;
      paymentDate: string;
      paymentMode: PaymentMode;
      referenceNumber: string | null;
      remainingAfterPayment: number;
    }
  | { ok: false; error: string } {
  const trimmedAmt = params.paymentAmount.trim();
  const amount = trimmedAmt === "" ? NaN : Number(trimmedAmt);
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      ok: false,
      error: "Payment amount must be strictly greater than 0.",
    };
  }

  const remainingBefore = round2(
    Math.max(0, params.invoiceAmount - params.confirmedPaidAmount)
  );
  if (
    !/^\d+(?:\.\d{1,2})?$/.test(trimmedAmt) ||
    Math.round(amount * 100) > Math.round(remainingBefore * 100)
  ) {
    return {
      ok: false,
      error: `Payment exceeds remaining balance of ₹${remainingBefore.toLocaleString("en-IN")}. Overpayments are blocked.`,
    };
  }

  const dateRes = parseDateStructured(params.paymentDate);
  if (dateRes.status !== "ok") {
    return {
      ok: false,
      error: "Please enter a valid payment date (YYYY-MM-DD).",
    };
  }

  return {
    ok: true,
    amount: round2(amount),
    paymentDate: dateRes.value,
    paymentMode: params.paymentMode,
    referenceNumber: params.referenceNumber?.trim() || null,
    remainingAfterPayment: round2(Math.max(0, remainingBefore - amount)),
  };
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatMonthLabel(monthKey: string): string {
  const [yearStr, monthStr] = monthKey.split("-");
  const mIdx = Number(monthStr) - 1;
  const monthName = MONTH_NAMES[mIdx] ?? monthStr;
  return `${monthName} ${yearStr?.slice(-2) ?? ""}`.trim();
}

export function isActiveOverdueInvoice(invoice: Invoice, asOfDate: string): boolean {
  if (!isActiveFinancialInvoice(invoice)) return false;
  if (invoice.status === "Disputed") return false;
  if (!invoice.final_statutory_payment_deadline) return false;
  if (computeInvoiceBalance(invoice, invoice.payments, asOfDate).outstandingAmount <= 0) {
    return false;
  }
  return diffDaysIso(asOfDate, invoice.final_statutory_payment_deadline) < 0;
}

export function computePortfolioCashSummary(params: {
  invoices: Invoice[];
  asOfDate: string;
}): PortfolioCashSummary {
  const { invoices, asOfDate } = params;
  let totalBilled = 0;
  let totalConfirmedPaid = 0;
  let totalOutstanding = 0;
  let overdueAmount = 0;
  let overdueCount = 0;
  let partiallyPaidCount = 0;
  let paidCount = 0;
  let pendingCount = 0;
  let disputedCount = 0;

  const bucketMap = new Map<
    string,
    { scheduledPayables: number; paidAmount: number; overdueAmount: number }
  >();

  const ensureBucket = (monthKey: string) => {
    const existing = bucketMap.get(monthKey);
    if (existing) return existing;
    const created = { scheduledPayables: 0, paidAmount: 0, overdueAmount: 0 };
    bucketMap.set(monthKey, created);
    return created;
  };

  for (const inv of invoices) {
    if (!isActiveFinancialInvoice(inv)) continue;

    const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
    totalBilled = round2(totalBilled + bal.totalAmount);
    totalConfirmedPaid = round2(totalConfirmedPaid + bal.confirmedPaid);
    totalOutstanding = round2(totalOutstanding + bal.outstandingAmount);

    if (bal.isFullyPaid) {
      paidCount++;
    } else if (inv.status === "Disputed") {
      disputedCount++;
    } else {
      pendingCount++;
    }

    if (bal.isPartiallyPaid) {
      partiallyPaidCount++;
    }

    const dueIso = inv.final_statutory_payment_deadline || inv.delivery_date || asOfDate;
    const dueMonthKey = dueIso.slice(0, 7);
    const dueBucket = ensureBucket(dueMonthKey);

    const isOverdue = isActiveOverdueInvoice(inv, asOfDate);

    if (isOverdue) {
      overdueCount++;
      overdueAmount = round2(overdueAmount + bal.outstandingAmount);
      dueBucket.overdueAmount = round2(dueBucket.overdueAmount + bal.outstandingAmount);
    }

    dueBucket.scheduledPayables = round2(
      dueBucket.scheduledPayables + bal.outstandingAmount
    );

    if (inv.payments && inv.payments.length > 0) {
      for (const p of inv.payments) {
        if (!paymentActiveOn(p, asOfDate)) continue;
        const pMonth = p.payment_date.slice(0, 7);
        const pBucket = ensureBucket(pMonth);
        pBucket.paidAmount = round2(pBucket.paidAmount + Number(p.amount));
      }
    } else if (bal.confirmedPaid > 0) {
      const pMonth = (inv.paid_date || dueIso).slice(0, 7);
      const pBucket = ensureBucket(pMonth);
      pBucket.paidAmount = round2(pBucket.paidAmount + bal.confirmedPaid);
    }
  }

  const monthlySeries: MonthlyCashflowPoint[] = Array.from(bucketMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([monthKey, vals]) => ({
      monthKey,
      label: formatMonthLabel(monthKey),
      scheduledPayables: vals.scheduledPayables,
      paidAmount: vals.paidAmount,
      overdueAmount: vals.overdueAmount,
    }));

  return {
    totalBilled,
    totalConfirmedPaid,
    totalOutstanding,
    overdueAmount,
    overdueCount,
    partiallyPaidCount,
    paidCount,
    pendingCount,
    disputedCount,
    monthlySeries,
  };
}
