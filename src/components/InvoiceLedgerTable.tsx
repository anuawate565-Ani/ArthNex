"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { diffDaysIso } from "@/lib/arbitrage";
import { formatInr, formatShortDate } from "@/lib/formatters";
import {
  DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG,
  getDuplicateDisplayLabel,
  isConfirmedDuplicate,
  isInDuplicateReviewQueue,
  isSuspectedDuplicate,
} from "@/lib/invoicePolicy";
import { formatCompactLakhs } from "@/lib/invoiceStatus";
import {
  computeInvoiceBalance,
  computeInvoiceDisplayBalances,
} from "@/lib/paymentLedger";
import type { AllocationCategory, Invoice, InvoiceAllocation } from "@/lib/types";

export type LedgerFilter =
  "all" | "pre_fy_risk" | "overridden" | "disputed" | "exempt_review" | "duplicates";

interface InvoiceLedgerTableProps {
  invoices: Invoice[];
  allocations: Record<string, InvoiceAllocation>;
  fyEndDate: string;
  asOfDate: string;
  taxSlabRate: number;
  actionBusy: boolean;
  selectedInvoiceId: string | null;
  onSelectInvoice: (invoice: Invoice) => void;
  onMarkPaidAndVoucher: (invoice: Invoice) => void;
  onQuickResolveDispute: (invoice: Invoice) => void;
  onDownloadAuditNote: (invoice: Invoice) => void;
}

const CATEGORY_STYLES: Record<AllocationCategory, string> = {
  "Pay Now": "bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/35",
  "Unfunded Risk": "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/35",
  "Safe to Defer": "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/35",
  Exempt: "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15",
  Disputed: "bg-indigo-500/15 text-indigo-300 ring-1 ring-indigo-400/35",
  "Pending Verification": "bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/35",
  Paid: "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/35",
  Duplicate: "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/35",
};

function renderUdyamBadge(inv: Invoice) {
  const v = inv.vendor;
  if (!v) return null;

  if (v.supplier_eligibility_status === "Eligible") {
    const isSyntheticSeed =
      v.eligibility_source?.toLowerCase().includes("synthetic") ||
      v.eligibility_source?.toLowerCase().includes("demo");
    return (
      <span
        title="Manual or synthetic workspace verification — no live Udyam, GST, or MCA API is queried."
        className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-300"
      >
        <ShieldCheck className="h-3 w-3" />
        {isSyntheticSeed ? "Synthetic Verified" : "Self-Verified"} ({v.enterprise_tier} •{" "}
        {v.activity_type})
      </span>
    );
  }
  if (v.supplier_eligibility_status === "Not_Eligible") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#94A3B8]">
        <CheckCircle2 className="h-3 w-3" />
        Exempt ({v.enterprise_tier} • {v.activity_type})
      </span>
    );
  }
  if (v.supplier_eligibility_status === "Historical_Status_Review") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-300">
        <ShieldAlert className="h-3 w-3" />
        Historical Review
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-300">
      <AlertCircle className="h-3 w-3" />
      {v.udyam_format_valid ? "Format Valid — Unverified" : "Pending Verification"}
    </span>
  );
}

export function InvoiceLedgerTable({
  invoices,
  allocations,
  fyEndDate,
  asOfDate,
  taxSlabRate,
  actionBusy,
  selectedInvoiceId,
  onSelectInvoice,
  onMarkPaidAndVoucher,
  onQuickResolveDispute,
  onDownloadAuditNote,
}: InvoiceLedgerTableProps) {
  const [filter, setFilter] = useState<LedgerFilter>("all");
  const [page, setPage] = useState(1);
  const pageSize = 10;

  const filtered = invoices.filter((inv) => {
    if (filter === "all") return true;
    if (filter === "duplicates") {
      return isInDuplicateReviewQueue(inv);
    }
    if (filter === "pre_fy_risk") {
      return (
        !isConfirmedDuplicate(inv) &&
        inv.status === "Pending" &&
        inv.vendor?.is_43bh_eligible === true &&
        inv.final_statutory_payment_deadline !== null &&
        inv.final_statutory_payment_deadline <= fyEndDate
      );
    }
    if (filter === "overridden") {
      return (
        !isConfirmedDuplicate(inv) &&
        ((inv.has_written_agreement && inv.agreed_credit_days > 45) ||
          !inv.has_written_agreement)
      );
    }
    if (filter === "disputed") {
      return !isConfirmedDuplicate(inv) && inv.status === "Disputed";
    }
    return (
      !isConfirmedDuplicate(inv) &&
      (inv.vendor?.supplier_eligibility_status === "Not_Eligible" ||
        inv.vendor?.supplier_eligibility_status === "Pending_Verification" ||
        inv.vendor?.supplier_eligibility_status === "Historical_Status_Review")
    );
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginated = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  useEffect(() => {
    setPage(1);
  }, [filter, invoices.length]);

  const tabs: Array<{ id: LedgerFilter; label: string; count: number }> = [
    { id: "all", label: "All Invoices", count: invoices.length },
    {
      id: "pre_fy_risk",
      label: `Pre-${formatShortDate(fyEndDate)} Risk`,
      count: invoices.filter(
        (i) =>
          !isConfirmedDuplicate(i) &&
          i.status === "Pending" &&
          i.vendor?.is_43bh_eligible &&
          i.final_statutory_payment_deadline &&
          i.final_statutory_payment_deadline <= fyEndDate
      ).length,
    },
    {
      id: "overridden",
      label: "Contract Overridden",
      count: invoices.filter(
        (i) =>
          !isConfirmedDuplicate(i) &&
          ((i.has_written_agreement && i.agreed_credit_days > 45) ||
            !i.has_written_agreement)
      ).length,
    },
    {
      id: "disputed",
      label: "Disputed",
      count: invoices.filter((i) => !isConfirmedDuplicate(i) && i.status === "Disputed")
        .length,
    },
    {
      id: "exempt_review",
      label: "Exempt / Review",
      count: invoices.filter(
        (i) =>
          !isConfirmedDuplicate(i) && i.vendor?.supplier_eligibility_status !== "Eligible"
      ).length,
    },
    {
      id: "duplicates",
      label: "Duplicate Review",
      count: invoices.filter(isInDuplicateReviewQueue).length,
    },
  ];

  return (
    <section className="saas-card min-w-0 overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-white/10 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">
            All MSME &amp; Vendor Invoices
          </h2>
          <p className="text-xs text-[#94A3B8]">
            Click any row for its full legal timeline, or use Actions to settle or
            dispute.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                filter === tab.id
                  ? "border-[#8B5CF6]/60 bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] text-white shadow-sm"
                  : "border-white/10 bg-white/[0.04] text-[#94A3B8] hover:bg-white/[0.08] hover:text-white"
              }`}
            >
              {tab.label}
              <span
                className={`tabular-nums rounded-full px-1.5 text-[10px] font-semibold ${
                  filter === tab.id
                    ? "bg-white/20 text-white"
                    : "bg-white/10 text-[#CBD5E1]"
                }`}
              >
                {tab.count}
              </span>
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="px-6 py-12 text-center text-sm text-[#94A3B8]">
          No invoices match your search or selected filter.
        </div>
      ) : (
        <div className="overflow-x-auto overscroll-x-contain">
          <table className="w-full min-w-[840px] border-collapse text-left">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.03] text-xs font-semibold text-[#94A3B8]">
                <th className="px-5 py-3">#</th>
                <th className="px-4 py-3">Vendor &amp; Udyam</th>
                <th className="px-4 py-3">Accepted</th>
                <th className="px-4 py-3">Legal Due Date</th>
                <th className="px-4 py-3 text-right">Amount</th>
                <th className="px-4 py-3 text-right">Tax Impact</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Next Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10 text-xs">
              {paginated.map((inv) => {
                const alloc = allocations[inv.id];
                const isSelected = inv.id === selectedInvoiceId;
                const isOverridden =
                  (inv.has_written_agreement && inv.agreed_credit_days > 45) ||
                  !inv.has_written_agreement;
                const daysLeft = inv.final_statutory_payment_deadline
                  ? diffDaysIso(asOfDate, inv.final_statutory_payment_deadline)
                  : null;

                return (
                  <tr
                    key={inv.id}
                    onClick={() => onSelectInvoice(inv)}
                    className={`cursor-pointer transition hover:bg-white/[0.05] ${
                      isSelected ? "bg-[#6D28D9]/15" : "bg-transparent"
                    }`}
                  >
                    <td className="whitespace-nowrap px-5 py-3.5 font-mono font-semibold text-white">
                      <div>{inv.invoice_number}</div>
                      {isConfirmedDuplicate(inv) && (
                        <span className="mt-0.5 inline-block rounded bg-rose-500/20 px-1.5 py-0.5 font-sans text-[10px] font-bold text-rose-300 ring-1 ring-rose-500/40">
                          {getDuplicateDisplayLabel(inv.duplicate_status)}
                        </span>
                      )}
                      {isSuspectedDuplicate(inv) && (
                        <span className="mt-0.5 inline-block rounded bg-amber-500/20 px-1.5 py-0.5 font-sans text-[10px] font-bold text-amber-300 ring-1 ring-amber-400/40">
                          {getDuplicateDisplayLabel(inv.duplicate_status)}
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-white">
                          {inv.vendor?.name ?? "Unknown Vendor"}
                        </span>
                        {isOverridden && (
                          <span
                            title={
                              inv.rule_applied_note ?? "Sec. 15 statutory cap applied"
                            }
                            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 ring-1 ring-amber-400/30"
                          >
                            45d Cap
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        {inv.vendor?.udyam_number && (
                          <span className="font-mono text-[11px] text-[#94A3B8]">
                            {inv.vendor.udyam_number}
                          </span>
                        )}
                        {renderUdyamBadge(inv)}
                      </div>
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 text-[#94A3B8]">
                      {inv.acceptance_date
                        ? formatShortDate(inv.acceptance_date)
                        : "Paused"}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5">
                      {inv.final_statutory_payment_deadline ? (
                        <div>
                          <div className="font-semibold text-white">
                            {formatShortDate(inv.final_statutory_payment_deadline)}
                          </div>
                          {inv.status === "Pending" && daysLeft !== null && (
                            <div
                              className={`tabular-nums mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium ${
                                daysLeft < 0
                                  ? "text-rose-400"
                                  : daysLeft <= 7
                                    ? "text-amber-300"
                                    : "text-[#94A3B8]"
                              }`}
                            >
                              <Clock className="h-3 w-3" />
                              {daysLeft < 0
                                ? `${Math.abs(daysLeft)}d overdue`
                                : `${daysLeft}d left`}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="font-medium text-sky-300">
                          Pending Defect Fix
                        </span>
                      )}
                    </td>

                    <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-white">
                      {(() => {
                        const disp = computeInvoiceDisplayBalances(inv, inv.payments);
                        if (disp.isConfirmedDuplicate) {
                          return (
                            <div>
                              <div className="text-rose-300">₹0 eligible</div>
                              <div className="text-[10px] font-normal text-[#94A3B8]">
                                Principal: {formatInr(disp.totalAmount)}
                              </div>
                              {(disp.confirmedPaid > 0 || disp.historicalBalance > 0) && (
                                <div className="text-[10px] font-normal text-[#94A3B8]">
                                  Hist. paid: {formatInr(disp.confirmedPaid)} • Hist. bal:{" "}
                                  {formatInr(disp.historicalBalance)}
                                </div>
                              )}
                            </div>
                          );
                        }
                        return (
                          <div>
                            <div>
                              {formatInr(
                                inv.status === "Paid"
                                  ? disp.totalAmount
                                  : disp.eligibleOutstandingAmount
                              )}
                            </div>
                            {disp.isPartiallyPaid && (
                              <div className="text-[10px] font-normal text-[#94A3B8]">
                                Paid {formatInr(disp.confirmedPaid)} of{" "}
                                {formatInr(disp.totalAmount)}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </td>

                    <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-white">
                      {alloc && alloc.estimatedTaxImpact > 0
                        ? formatInr(alloc.estimatedTaxImpact)
                        : "—"}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5">
                      {isConfirmedDuplicate(inv) ? (
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${CATEGORY_STYLES.Duplicate}`}
                        >
                          CONFIRMED DUPLICATE
                        </span>
                      ) : (
                        alloc && (
                          <span
                            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                              CATEGORY_STYLES[alloc.category]
                            }`}
                          >
                            {alloc.category}
                          </span>
                        )
                      )}
                    </td>

                    <td
                      className="whitespace-nowrap px-4 py-3.5 text-right"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isConfirmedDuplicate(inv) ? (
                        <div className="inline-flex flex-col items-end gap-1">
                          <span
                            title={DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG}
                            className="rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[10px] font-bold text-rose-300"
                          >
                            Duplicate — Blocked
                          </span>
                          <button
                            type="button"
                            onClick={() => onSelectInvoice(inv)}
                            className="cursor-pointer text-[10px] font-semibold text-[#A78BFA] hover:underline"
                          >
                            Audit Review
                          </button>
                        </div>
                      ) : inv.status === "Paid" ? (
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
                          className="cursor-pointer rounded-lg border border-sky-400/30 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-300 transition hover:bg-sky-500/25 disabled:opacity-50"
                        >
                          Mark Fixed
                        </button>
                      ) : inv.vendor?.supplier_eligibility_status === "Not_Eligible" ? (
                        <span className="text-[11px] font-medium text-[#94A3B8]">
                          No Rush
                        </span>
                      ) : (
                        (() => {
                          const bal = computeInvoiceBalance(inv, inv.payments);
                          const eligibleOutstanding = bal.outstandingAmount;
                          if (eligibleOutstanding <= 0) {
                            return (
                              <span className="text-[11px] font-medium text-emerald-300">
                                Settled
                              </span>
                            );
                          }
                          return (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => onMarkPaidAndVoucher(inv)}
                              className="arthnex-btn-primary cursor-pointer rounded-lg px-3 py-1.5 text-[11px] font-semibold disabled:opacity-50"
                            >
                              Review payment{" "}
                              {formatCompactLakhs(
                                Math.round(eligibleOutstanding * (taxSlabRate / 100))
                              )}
                            </button>
                          );
                        })()
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-white/[0.02] px-4 py-3 text-xs text-[#94A3B8] sm:px-5">
              <span className="tabular-nums">
                Showing {(safePage - 1) * pageSize + 1}–
                {Math.min(safePage * pageSize, filtered.length)} of {filtered.length}{" "}
                invoices
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="cursor-pointer rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1 font-medium text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Previous
                </button>
                <span className="tabular-nums font-medium text-white">
                  Page {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="cursor-pointer rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1 font-medium text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
