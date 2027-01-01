"use client";

import { BookOpen, Download, FileSpreadsheet, FileText } from "lucide-react";
import { classifyMsme1Bucket, type ReportExportKind } from "@/lib/exports";
import { formatInr, formatShortDate } from "@/lib/formatters";
import { getFinancialYearForRegime } from "@/lib/financialYear";
import { isActiveFinancialInvoice } from "@/lib/invoicePolicy";
import { computeInvoiceBalance } from "@/lib/paymentLedger";
import type { Invoice, PurchaseOrder, TaxRegime } from "@/lib/types";

interface ComplianceReportsViewProps {
  invoices: Invoice[];
  purchaseOrders?: PurchaseOrder[];
  taxRegime: TaxRegime;
  asOfDate: string;
  onExportMsme1: () => void;
  onExportReport?: (kind: ReportExportKind) => void;
  onDownloadAuditNote: (invoice: Invoice) => void;
}

const REPORT_CARDS: Array<{
  kind: ReportExportKind;
  title: string;
  description: string;
}> = [
  {
    kind: "invoice_register",
    title: "Active Invoice Register",
    description:
      "Active non-duplicate invoices with UUID, billed, paid, outstanding, and PO match.",
  },
  {
    kind: "audit_invoice_register",
    title: "Full Audit Invoice Register",
    description:
      "Complete ledger including confirmed duplicates (clearly labeled, excluded from payables).",
  },
  {
    kind: "outstanding_payables",
    title: "Outstanding Payables Aging",
    description: "Open and partially settled invoices ranked with days remaining.",
  },
  {
    kind: "overdue_invoices",
    title: "Overdue Invoices Exposure",
    description: "Unpaid invoices past their Sec. 15 statutory payment deadline.",
  },
  {
    kind: "paid_invoices",
    title: "Paid & Partial Settlements",
    description: "Settled and partially paid invoice balances with payment dates.",
  },
  {
    kind: "vendor_summary",
    title: "Vendor-Wise Payables Summary",
    description: "Grouped supplier totals, Udyam numbers, and outstanding exposure.",
  },
  {
    kind: "po_mismatch",
    title: "PO Variance & Mismatch Report",
    description: "Invoices diverging from linked Purchase Order amounts or quantities.",
  },
  {
    kind: "discrepancy_report",
    title: "Discrepancy & Anomaly Log",
    description: "Line-item math errors, tax mismatches, price spikes, and conflicts.",
  },
  {
    kind: "duplicate_invoices",
    title: "Duplicate Review Queue",
    description: "Suspected and reviewed duplicate invoice entries with hashes.",
  },
  {
    kind: "payment_history",
    title: "Payment Ledger History",
    description: "Full audit log of confirmed and reversed payment transactions.",
  },
];

export function ComplianceReportsView({
  invoices,
  purchaseOrders = [],
  taxRegime,
  asOfDate,
  onExportMsme1,
  onExportReport,
  onDownloadAuditNote,
}: ComplianceReportsViewProps) {
  const eligibleInvoices = invoices.filter(
    (i) => i.vendor?.is_43bh_eligible && isActiveFinancialInvoice(i)
  );

  const fyConfig = getFinancialYearForRegime(taxRegime);
  return (
    <div className="animate-page-enter space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white">
            <FileSpreadsheet className="h-6 w-6 text-[#A78BFA]" />
            Compliance Reports &amp; Legal Rules
          </h1>
          <p className="mt-0.5 text-sm text-[#94A3B8]">
            Draft MCA Form MSME-1 half-yearly schedule, Form 3CD Clause 22 working papers,
            and statutory rules.
          </p>
        </div>
        <button
          type="button"
          onClick={onExportMsme1}
          className="arthnex-btn-primary inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold sm:w-auto"
        >
          <Download className="h-4 w-4" />
          Download Form MSME-1 Draft CSV
        </button>
      </div>

      <details className="saas-card p-4">
        <summary>Trace a statutory deadline · MSMED-15-16 / decision-v1</summary>
        <p>
          India · MSMED Act 2006, sections 2(b), 15 and 16. Review supplier coverage,
          acceptance, timely written objections and the written agreement before relying
          on a deadline. Udyam format checks alone cannot establish eligibility.
        </p>
        <p>
          Interest is a scenario estimate using 30-day rests. Rate changes, historical
          disputes and legal applicability require review.{" "}
          <a href="https://www.indiacode.nic.in/bitstream/123456789/19412/1/msme_act_2006.pdf">
            India Code · official Act
          </a>
        </p>
        {eligibleInvoices.map((inv) => (
          <p key={inv.id}>
            {inv.invoice_number} · delivery {inv.delivery_date} · acceptance{" "}
            {inv.acceptance_date ?? "review required"} · objection{" "}
            {inv.written_objection_date ?? "none recorded"} · resolution{" "}
            {inv.objection_resolution_date ?? "none recorded"} · deadline{" "}
            {inv.final_statutory_payment_deadline ?? "unavailable"} ·{" "}
            {inv.rule_applied_note}
          </p>
        ))}
      </details>
      {/* Form MSME-1 Preview Table */}
      <div className="saas-card min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="h-4 w-4 text-[#A78BFA]" />
            <h2 className="text-base font-semibold text-white">
              MCA Form MSME-1 Draft Preview (S.O. 2751(E))
            </h2>
          </div>
          <span className="rounded-full bg-amber-500/15 px-3 py-0.5 text-[11px] font-semibold text-amber-300 ring-1 ring-amber-400/30">
            DRAFT PREPARATION EXPORT — NOT AN OFFICIAL MCA FILING
          </span>
        </div>

        <div className="overflow-x-auto overscroll-x-contain">
          <table className="w-full min-w-[700px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.03] font-semibold text-[#94A3B8]">
                <th className="px-5 py-3">Supplier &amp; Udyam</th>
                <th className="px-4 py-3">Invoice #</th>
                <th className="px-4 py-3">Acceptance</th>
                <th className="px-4 py-3 text-right">Amount</th>
                <th className="px-4 py-3">S.O. 2751(E) Bucket</th>
                <th className="px-4 py-3 text-right">Clause 22 Note</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {eligibleInvoices.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-[#94A3B8]">
                    No eligible MSME invoices in current workspace.
                  </td>
                </tr>
              ) : (
                eligibleInvoices.map((inv) => {
                  const { bucket, elapsedDays, asOfStatus, historyIncomplete } =
                    classifyMsme1Bucket(inv, asOfDate);
                  const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
                  const reportAmount = bal.isFullyPaid
                    ? bal.totalAmount
                    : bal.outstandingAmount;
                  return (
                    <tr key={inv.id} className="transition hover:bg-white/[0.04]">
                      <td className="px-5 py-3.5">
                        <div className="font-semibold text-white">{inv.vendor?.name}</div>
                        <div className="font-mono text-[11px] text-[#94A3B8]">
                          {inv.vendor?.udyam_number}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 font-mono font-medium text-white">
                        {inv.invoice_number}
                      </td>
                      <td className="px-4 py-3.5 text-[#CBD5E1]">
                        {inv.acceptance_date
                          ? `${formatShortDate(inv.acceptance_date)} (${elapsedDays}d)`
                          : "Pending Fix"}
                      </td>
                      <td className="tabular-nums px-4 py-3.5 text-right font-semibold text-white">
                        <div>{formatInr(reportAmount)}</div>
                        {(bal.isPartiallyPaid || asOfStatus === "Partial") && (
                          <div className="text-[10px] font-normal text-[#94A3B8]">
                            of {formatInr(bal.totalAmount)}
                          </div>
                        )}
                        {historyIncomplete && (
                          <div className="text-[10px] font-normal text-amber-300">
                            Incomplete history
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-sky-300 ring-1 ring-sky-400/30">
                          {bucket}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => onDownloadAuditNote(inv)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/10"
                        >
                          <FileText className="h-3.5 w-3.5 text-[#A78BFA]" />
                          Working Note
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Financial Operations & Audit CSV Exports */}
      {onExportReport && (
        <div className="saas-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div>
              <h2 className="text-base font-semibold text-white">
                Financial Operations &amp; Audit CSV Exports
              </h2>
              <p className="text-xs text-[#94A3B8]">
                Deterministic, formula-injection-sanitized exports grounded in live
                ledger, PO ({purchaseOrders.length}), and payment records.
              </p>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {REPORT_CARDS.map((card) => (
              <div
                key={card.kind}
                className="flex flex-col justify-between rounded-2xl border border-white/10 bg-white/[0.03] p-4 transition hover:border-[#7C3AED]/40"
              >
                <div>
                  <div className="text-xs font-bold text-white">{card.title}</div>
                  <p className="mt-1 text-[11px] leading-relaxed text-[#94A3B8]">
                    {card.description}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onExportReport(card.kind)}
                  className="mt-3 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-[#A78BFA] transition hover:bg-white/10 hover:text-white"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export CSV
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Plain-English Legal Rules Guide */}
      <div className="saas-card p-4 sm:p-6">
        <div className="flex items-center gap-2 border-b border-white/10 pb-3">
          <BookOpen className="h-4 w-4 text-[#A78BFA]" />
          <h2 className="text-base font-semibold text-white">
            Plain-English Statutory Rules Guide ({fyConfig.shortLabel} • Cutoff{" "}
            {fyConfig.fyEnd})
          </h2>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <h3 className="text-xs font-bold text-white">
              1. The 15-Day &amp; 45-Day Rule (MSMED Act Sec. 15)
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#CBD5E1]">
              With a written agreement, payment is due by the agreed date capped at{" "}
              <strong className="text-white">45 calendar days</strong> from acceptance
              (Net-60/90 contracts are overridden to 45d). With no written agreement,
              payment is due within <strong className="text-white">15 days</strong>.
            </p>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <h3 className="text-xs font-bold text-white">
              2. Quality Disputes Reset the Clock (Sec. 2(b))
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#CBD5E1]">
              A written defect objection raised{" "}
              <strong className="text-white">within 15 days of physical delivery</strong>{" "}
              pauses deemed acceptance until the supplier fixes the defect. Objections
              raised on Day 16+ do not pause the statutory clock.
            </p>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <h3 className="text-xs font-bold text-white">
              3. Tax Deduction Deferral (Sec. 37(2)(g) / Sec. 43B(h))
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#CBD5E1]">
              Overdue Micro &amp; Small Manufacturing/Service payables at March 31 are
              deferred for tax deduction until the year actually paid. Medium enterprises,
              Traders (NIC 45/46/47), and Unregistered suppliers are exempt.
            </p>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <h3 className="text-xs font-bold text-white">
              4. 3× RBI Interest &amp; Sec. 23 Non-Deductibility
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#CBD5E1]">
              Late payments incur compound interest with monthly rests at{" "}
              <strong className="text-white">3× the applicable RBI Bank Rate</strong>{" "}
              (verify current rate against the official RBI notification or Tax
              Optimizer), which is permanently disallowed as a tax expense under Sec. 23.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
