"use client";

import { EvidenceReview } from "./EvidenceReview";
import { readFieldEvidence } from "@/lib/fieldEvidence";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ClipboardCheck,
  Clock,
  FileText,
  History,
  Paperclip,
  ShieldCheck,
  Wallet,
  X,
} from "lucide-react";

const MAX_EVIDENCE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_EVIDENCE_EXTS = new Set([".pdf", ".txt", ".png", ".jpg", ".jpeg"]);
const ALLOWED_EVIDENCE_MIMES = new Set([
  "application/pdf",
  "text/plain",
  "image/png",
  "image/jpeg",
]);
import { addDaysIso } from "@/lib/arbitrage";
import {
  DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG,
  findScopedPurchaseOrderForInvoice,
  getDuplicateDisplayLabel,
  isConfirmedDuplicate,
  isSameCompanyAndVendor,
} from "@/lib/invoicePolicy";
import { computeDocumentSha256 } from "@/lib/duplicateDetection";
import { formatInr, formatShortDate } from "@/lib/formatters";
import { computeInvoiceBalance, validateNewPaymentInput } from "@/lib/paymentLedger";
import { matchInvoiceToPurchaseOrder } from "@/lib/poMatching";
import type {
  DiscrepancyStatus,
  DuplicateStatus,
  EvidenceType,
  Invoice,
  InvoiceAllocation,
  PaymentMode,
  PurchaseOrder,
  TaxRegime,
} from "@/lib/types";

type DrawerTab = "audit" | "payments" | "discrepancies" | "evidence";

interface InvoiceAuditDrawerProps {
  invoice: Invoice | null;
  purchaseOrders?: PurchaseOrder[];
  allocation: InvoiceAllocation | undefined;
  taxRegime: TaxRegime;
  fyEndDate: string;
  asOfDate: string;
  isBusy: boolean;
  onClose: () => void;
  onLogObjection: (
    invoice: Invoice,
    objectionDate: string,
    reason: string
  ) => Promise<void>;
  onResolveObjection: (invoice: Invoice, resolvedDate: string) => Promise<void>;
  onRecordPayment?: (
    invoice: Invoice,
    input: {
      amount: number;
      paymentDate: string;
      paymentMode: PaymentMode;
      referenceNumber: string | null;
      notes: string | null;
    }
  ) => Promise<void>;
  onReversePayment?: (invoice: Invoice, paymentId: string) => Promise<void>;
  onUpdateDiscrepancyStatus?: (
    invoice: Invoice,
    discrepancyId: string,
    status: DiscrepancyStatus,
    reason?: string
  ) => Promise<void>;
  onUpdateDuplicateStatus?: (invoice: Invoice, status: DuplicateStatus) => Promise<void>;
  onAddEvidence?: (
    invoice: Invoice,
    input: {
      evidenceType: EvidenceType;
      fileName: string | null;
      mimeType: string | null;
      fileSizeBytes: number | null;
      sha256Hash: string | null;
      notes: string | null;
    }
  ) => Promise<void>;
  onVerifyVendor: (invoice: Invoice) => Promise<void>;
  onDownloadAuditNote: (invoice: Invoice) => void;
}

export function InvoiceAuditDrawer({
  invoice,
  purchaseOrders = [],
  allocation,
  taxRegime,
  fyEndDate,
  asOfDate,
  isBusy,
  onClose,
  onLogObjection,
  onResolveObjection,
  onRecordPayment,
  onReversePayment,
  onUpdateDiscrepancyStatus,
  onUpdateDuplicateStatus,
  onAddEvidence,
  onVerifyVendor,
  onDownloadAuditNote,
}: InvoiceAuditDrawerProps) {
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("audit");
  const [objectionDate, setObjectionDate] = useState("");
  const [objectionReason, setObjectionReason] = useState("");
  const [resolvedDate, setResolvedDate] = useState(asOfDate);
  const [paidDate, setPaidDate] = useState("");
  const [payAmount, setPayAmount] = useState("");
  const [payMode, setPayMode] = useState<PaymentMode | "">("");
  const [payRef, setPayRef] = useState("");
  const [payNotes, setPayNotes] = useState("");
  const [evdType, setEvdType] = useState<EvidenceType>("delivery_proof");
  const [evdNotes, setEvdNotes] = useState("");
  const [evdFile, setEvdFile] = useState<{
    name: string;
    type: string;
    size: number;
    hash: string;
  } | null>(null);
  const [discrepancyReasons, setDiscrepancyReasons] = useState<Record<string, string>>(
    {}
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setDrawerTab("audit");
    setObjectionDate("");
    setObjectionReason("");
    setResolvedDate(asOfDate);
    setPaidDate(asOfDate);
    setPayAmount("");
    setPayMode("NEFT");
    setPayRef("");
    setPayNotes("");
    setEvdType("delivery_proof");
    setEvdNotes("");
    setEvdFile(null);
    setDiscrepancyReasons({});
    setLocalError(null);
  }, [invoice?.id, asOfDate]);

  if (!invoice) return null;

  const balance = computeInvoiceBalance(invoice, invoice.payments);
  const isDup = isConfirmedDuplicate(invoice);
  const linkedPo = findScopedPurchaseOrderForInvoice(invoice, purchaseOrders);
  const crossVendorPo = invoice.po_id
    ? (purchaseOrders.find(
        (p) => p.id === invoice.po_id && !isSameCompanyAndVendor(invoice, p)
      ) ?? null)
    : null;
  const poMatch = linkedPo
    ? matchInvoiceToPurchaseOrder({
        invoice,
        purchaseOrder: linkedPo,
        poLineItems: linkedPo.line_items,
        invoiceLineItems: invoice.line_items,
      })
    : null;
  const payments = invoice.payments ?? [];
  const discrepancies = invoice.discrepancies ?? [];
  const evidenceList = invoice.evidence ?? [];
  const auditEvents = invoice.audit_events ?? [];

  const maxObjectionDate = addDaysIso(invoice.delivery_date, 15);
  const openObjection = invoice.defect_objections?.find((o) => !o.resolved_date);

  const handleObjectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const dt = objectionDate || invoice.delivery_date;
    if (!objectionReason.trim()) {
      setLocalError("Please enter a written defect objection reason.");
      return;
    }
    try {
      await onLogObjection(invoice, dt, objectionReason.trim());
      setObjectionReason("");
      setObjectionDate("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Failed to log objection.");
    }
  };

  const handleResolve = async () => {
    setLocalError(null);
    try {
      await onResolveObjection(invoice, resolvedDate);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Failed to resolve objection.");
    }
  };

  const timelineSteps = [
    {
      label: "1. Physical Delivery / Service Rendered",
      value: formatShortDate(invoice.delivery_date),
      detail: `15-day Sec. 2(b) written objection window closes on ${formatShortDate(maxObjectionDate)}.`,
      tone: "neutral",
    },
    {
      label: "2. Written Defect Objection (Sec. 2(b))",
      value: invoice.written_objection_date
        ? formatShortDate(invoice.written_objection_date)
        : "Not recorded",
      detail: invoice.written_objection_date
        ? invoice.objection_resolution_date
          ? `Resolved on ${formatShortDate(invoice.objection_resolution_date)} — supplier removal date sets acceptance.`
          : "Clock paused until supplier removes defect."
        : `Deemed acceptance applies on delivery date (${formatShortDate(invoice.deemed_acceptance_date)}).`,
      tone:
        invoice.written_objection_date && !invoice.objection_resolution_date
          ? "warn"
          : "neutral",
    },
    {
      label: "3. Acceptance Date & Statutory Appointed Day",
      value: invoice.acceptance_date
        ? `${formatShortDate(invoice.acceptance_date)} → Appointed Day ${formatShortDate(invoice.statutory_appointed_day)}`
        : "Pending Defect Removal",
      detail:
        "Sec. 2(b): Appointed day is the day immediately following 15 days from acceptance.",
      tone: "neutral",
    },
    {
      label: "4. Sec. 15 Payment Deadline & Interest Start",
      value: invoice.final_statutory_payment_deadline
        ? `${formatShortDate(invoice.final_statutory_payment_deadline)} (Interest: ${formatShortDate(invoice.interest_commencement_date)})`
        : "Pending Defect Removal",
      detail: invoice.rule_applied_note ?? "Awaiting acceptance date",
      tone: "accent",
    },
    {
      label: `5. ${taxRegime === "ITA_1961_43BH" ? "Sec. 43B(h)" : "Sec. 37(2)(g)"} Year-End Cutoff (${formatShortDate(fyEndDate)})`,
      value: allocation?.category ?? invoice.status,
      detail: allocation?.reason ?? "",
      tone:
        allocation?.category === "Unfunded Risk"
          ? "danger"
          : allocation?.category === "Pay Now" || allocation?.category === "Safe to Defer"
            ? "ok"
            : "neutral",
    },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Invoice Legal Audit Inspector"
      className="fixed inset-0 z-50 flex justify-end bg-[#040714]/75 backdrop-blur-sm"
    >
      <div className="arthnex-dark-drawer flex h-full w-full max-w-xl flex-col bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-2 border-b border-[#E3E8EE] px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold text-[#635BFF]">
                {invoice.invoice_number}
              </span>
              <span className="rounded bg-[#F6F9FC] px-2 py-0.5 text-[11px] font-medium text-[#425466]">
                {invoice.status}
              </span>
            </div>
            <h3 className="mt-1 text-lg font-semibold text-[#0A2540]">
              {invoice.vendor?.name}
            </h3>
            <p className="tabular-nums text-sm font-medium text-[#425466]">
              Principal: {formatInr(Number(invoice.amount))} •{" "}
              <span className="font-mono text-xs">
                {invoice.vendor?.udyam_number ?? "No Udyam"}
              </span>
            </p>
            {isDup && (
              <p className="mt-0.5 text-[11px] font-semibold text-rose-400">
                Eligible payable: ₹0 (excluded from active totals • Hist. paid:{" "}
                {formatInr(balance.confirmedPaid)} • Hist. bal:{" "}
                {formatInr(balance.outstandingAmount)})
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close audit drawer"
            className="cursor-pointer rounded-md p-1.5 text-[#697386] hover:bg-[#F6F9FC] hover:text-[#0A2540]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex flex-wrap gap-1 border-b border-[#E3E8EE] bg-[#F6F9FC] px-4 py-2 sm:px-6">
          {[
            { id: "audit" as const, label: "Audit & Sec. 2(b)", icon: Clock },
            {
              id: "payments" as const,
              label: `Payments (${payments.length})`,
              icon: Wallet,
            },
            {
              id: "discrepancies" as const,
              label: `PO & Checks (${discrepancies.length})`,
              icon: ClipboardCheck,
            },
            {
              id: "evidence" as const,
              label: `Evidence (${evidenceList.length})`,
              icon: History,
            },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = drawerTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setLocalError(null);
                  setDrawerTab(tab.id);
                }}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  active
                    ? "bg-[#1864F2] text-white shadow-xs"
                    : "text-[#425466] hover:bg-white"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {isDup && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/45 bg-rose-500/15 p-3 text-xs text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
              <div>
                <div className="font-bold">
                  {getDuplicateDisplayLabel(invoice.duplicate_status)} —{" "}
                  {DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG}
                </div>
                <p className="mt-0.5 text-[11px] text-rose-100/90">
                  Excluded from active payables, overdue totals, Tax Optimizer, and
                  alerts. Evidence, audit trail, and historical payment reversals remain
                  available.
                </p>
              </div>
            </div>
          )}

          {localError && (
            <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-[#DF1B41]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{localError}</span>
            </div>
          )}

          {drawerTab === "payments" && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#E3E8EE] bg-[#F6F9FC] p-3 text-xs">
                <div>
                  <div className="text-[11px] text-[#697386]">Billed Total</div>
                  <div className="tabular-nums font-bold text-[#0A2540]">
                    {formatInr(balance.totalAmount)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#697386]">Confirmed Paid</div>
                  <div className="tabular-nums font-bold text-emerald-700">
                    {formatInr(balance.confirmedPaid)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#697386]">Remaining</div>
                  <div className="tabular-nums font-bold text-[#1864F2]">
                    {formatInr(balance.outstandingAmount)}
                  </div>
                </div>
              </div>

              {!isDup && onRecordPayment && balance.outstandingAmount > 0 && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setLocalError(null);
                    if (!payMode) {
                      setLocalError("Choose the actual payment method.");
                      return;
                    }
                    const check = validateNewPaymentInput({
                      invoiceAmount: balance.totalAmount,
                      confirmedPaidAmount: balance.confirmedPaid,
                      paymentAmount: payAmount,
                      paymentDate: paidDate,
                      paymentMode: payMode,
                      referenceNumber: payRef,
                    });
                    if (!check.ok) {
                      setLocalError(check.error);
                      return;
                    }
                    try {
                      await onRecordPayment(invoice, {
                        amount: check.amount,
                        paymentDate: check.paymentDate,
                        paymentMode: check.paymentMode,
                        referenceNumber: check.referenceNumber,
                        notes: payNotes.trim() || null,
                      });
                      setPayAmount("");
                      setPayRef("");
                      setPayNotes("");
                    } catch (err) {
                      setLocalError(
                        err instanceof Error ? err.message : "Failed to record payment."
                      );
                    }
                  }}
                  className="space-y-3 rounded-xl border border-[#E3E8EE] p-4 text-xs"
                >
                  <div className="font-semibold text-[#0A2540]">
                    Record Partial or Full Payment
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label className="block text-[11px] font-medium text-[#425466]">
                        Amount (INR, max {formatInr(balance.outstandingAmount)})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        placeholder={String(balance.outstandingAmount)}
                        value={payAmount}
                        onChange={(e) => setPayAmount(e.target.value)}
                        className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#425466]">
                        Payment Date
                      </label>
                      <input
                        type="date"
                        value={paidDate}
                        onChange={(e) => setPaidDate(e.target.value)}
                        className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#425466]">
                        Mode
                      </label>
                      <select
                        value={payMode}
                        onChange={(e) => setPayMode(e.target.value as PaymentMode)}
                        className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-xs"
                      >
                        <option value="">Select method</option>
                        <option value="NEFT">NEFT</option>
                        <option value="RTGS">RTGS</option>
                        <option value="IMPS">IMPS</option>
                        <option value="UPI">UPI</option>
                        <option value="Cheque">Cheque</option>
                        <option value="Bank_Transfer">Bank Transfer</option>
                        <option value="Other">Other</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#425466]">
                        UTR / Ref #
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. UTR-994821"
                        value={payRef}
                        onChange={(e) => setPayRef(e.target.value)}
                        className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                  </div>
                  <input
                    type="text"
                    placeholder="Payment note (optional)"
                    value={payNotes}
                    onChange={(e) => setPayNotes(e.target.value)}
                    className="w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="submit"
                    disabled={isBusy}
                    className="cursor-pointer rounded-md bg-[#1864F2] px-3 py-1.5 font-semibold text-white hover:bg-[#1557D0] disabled:opacity-50"
                  >
                    {isBusy ? "Saving..." : "Record Payment"}
                  </button>
                </form>
              )}

              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#697386]">
                  Payment History
                </h4>
                {payments.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-[#E3E8EE] p-3 text-xs text-[#697386]">
                    No payment ledger entries recorded yet.
                  </p>
                ) : (
                  payments.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[#E3E8EE] p-3 text-xs"
                    >
                      <div>
                        <div className="font-semibold text-[#0A2540]">
                          {formatInr(Number(p.amount))} via {p.payment_mode} •{" "}
                          <span
                            className={
                              p.status === "Confirmed"
                                ? "text-emerald-700"
                                : "text-slate-500"
                            }
                          >
                            {p.status}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#697386]">
                          {formatShortDate(p.payment_date)}
                          {p.reference_number ? ` • Ref ${p.reference_number}` : ""}
                        </div>
                      </div>
                      {onReversePayment && p.status === "Confirmed" && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={async () => {
                            setLocalError(null);
                            try {
                              await onReversePayment(invoice, p.id);
                            } catch (err) {
                              setLocalError(
                                err instanceof Error
                                  ? err.message
                                  : "Failed to reverse payment."
                              );
                            }
                          }}
                          className="cursor-pointer rounded border border-[#E3E8EE] px-2 py-1 text-[11px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
                        >
                          Reverse
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {drawerTab === "discrepancies" && (
            <div className="space-y-4">
              {crossVendorPo ? (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/15 p-4 text-xs text-amber-200">
                  <div className="font-bold">
                    Cross-Vendor PO Link Detected: {crossVendorPo.po_number}
                  </div>
                  <p className="mt-1 text-[11px]">
                    PO belongs to {crossVendorPo.vendor?.name ?? crossVendorPo.vendor_id},
                    while this invoice belongs to{" "}
                    {invoice.vendor?.name ?? invoice.vendor_id}. Existing record preserved
                    for audit review; not treated as a valid match.
                  </p>
                </div>
              ) : poMatch ? (
                <div className="rounded-xl border border-[#E3E8EE] bg-[#F6F9FC] p-4 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-[#0A2540]">
                      Linked PO: {linkedPo?.po_number}
                    </span>
                    <span className="font-mono font-semibold text-[#1864F2]">
                      Score {poMatch.score}% ({poMatch.status.replace(/_/g, " ")})
                    </span>
                  </div>
                  <p className="mt-1 text-[#425466]">{poMatch.summary}</p>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-[#E3E8EE] p-3 text-xs text-[#697386]">
                  No Purchase Order linked. Visit Purchase Orders tab to match.
                </div>
              )}

              {invoice.duplicate_status && invoice.duplicate_status !== "none" && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs">
                  <div className="font-bold text-amber-900">
                    Duplicate Review Status: {invoice.duplicate_status.replace(/_/g, " ")}
                  </div>
                  {onUpdateDuplicateStatus && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setLocalError(null);
                          try {
                            await onUpdateDuplicateStatus(invoice, "confirmed_distinct");
                          } catch (err) {
                            setLocalError(
                              err instanceof Error
                                ? err.message
                                : "Failed to update duplicate status."
                            );
                          }
                        }}
                        className="cursor-pointer rounded bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white"
                      >
                        Mark Legitimate Separate
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setLocalError(null);
                          try {
                            await onUpdateDuplicateStatus(invoice, "confirmed_duplicate");
                          } catch (err) {
                            setLocalError(
                              err instanceof Error
                                ? err.message
                                : "Failed to update duplicate status."
                            );
                          }
                        }}
                        className="cursor-pointer rounded bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white"
                      >
                        Confirm Duplicate
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#697386]">
                  Detected Discrepancies &amp; Risks
                </h4>
                {discrepancies.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-[#E3E8EE] p-3 text-xs text-[#697386]">
                    Zero arithmetic, tax, or PO discrepancies logged on this invoice.
                  </p>
                ) : (
                  discrepancies.map((d) => (
                    <div
                      key={d.id}
                      className="rounded-lg border border-[#E3E8EE] p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-[#0A2540]">{d.title}</span>
                        <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-semibold uppercase">
                          {d.severity} • {d.status}
                        </span>
                      </div>
                      <p className="mt-1 text-[#425466]">{d.explanation}</p>
                      {onUpdateDiscrepancyStatus && d.status === "open" && (
                        <div className="mt-2.5 space-y-2">
                          <div>
                            <label
                              htmlFor={`disc-reason-${d.id}`}
                              className="block text-[10px] font-medium text-[#697386]"
                            >
                              Resolution / dismissal reason (min 8 chars, logged to audit
                              trail)
                            </label>
                            <input
                              id={`disc-reason-${d.id}`}
                              type="text"
                              value={discrepancyReasons[d.id] ?? ""}
                              onChange={(e) =>
                                setDiscrepancyReasons((prev) => ({
                                  ...prev,
                                  [d.id]: e.target.value,
                                }))
                              }
                              placeholder="e.g. Credit note received and verified"
                              className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-[11px] text-[#0A2540]"
                            />
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={async () => {
                                setLocalError(null);
                                const reason = (discrepancyReasons[d.id] ?? "").trim();
                                if (reason.length < 8) {
                                  setLocalError(
                                    "Please enter a resolution reason of at least 8 characters."
                                  );
                                  return;
                                }
                                try {
                                  await onUpdateDiscrepancyStatus(
                                    invoice,
                                    d.id,
                                    "resolved",
                                    reason
                                  );
                                  setDiscrepancyReasons((prev) => {
                                    const next = { ...prev };
                                    delete next[d.id];
                                    return next;
                                  });
                                } catch (err) {
                                  setLocalError(
                                    err instanceof Error
                                      ? err.message
                                      : "Failed to resolve discrepancy."
                                  );
                                }
                              }}
                              className="cursor-pointer rounded border border-[#E3E8EE] px-2 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                            >
                              Resolve
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={async () => {
                                setLocalError(null);
                                const reason = (discrepancyReasons[d.id] ?? "").trim();
                                if (reason.length < 8) {
                                  setLocalError(
                                    "Please enter a dismissal reason of at least 8 characters."
                                  );
                                  return;
                                }
                                try {
                                  await onUpdateDiscrepancyStatus(
                                    invoice,
                                    d.id,
                                    "dismissed",
                                    reason
                                  );
                                  setDiscrepancyReasons((prev) => {
                                    const next = { ...prev };
                                    delete next[d.id];
                                    return next;
                                  });
                                } catch (err) {
                                  setLocalError(
                                    err instanceof Error
                                      ? err.message
                                      : "Failed to dismiss discrepancy."
                                  );
                                }
                              }}
                              className="cursor-pointer rounded border border-[#E3E8EE] px-2 py-1 text-[11px] font-semibold text-[#697386] hover:bg-slate-50 disabled:opacity-50"
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {drawerTab === "evidence" && (
            <div className="space-y-4">
              {onAddEvidence && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setLocalError(null);
                    if (!evdFile && !evdNotes.trim()) {
                      setLocalError(
                        "Attach a supporting document or enter an audit note."
                      );
                      return;
                    }
                    try {
                      await onAddEvidence(invoice, {
                        evidenceType: evdType,
                        fileName: evdFile?.name ?? null,
                        mimeType: evdFile?.type ?? null,
                        fileSizeBytes: evdFile?.size ?? null,
                        sha256Hash: evdFile?.hash ?? null,
                        notes: evdNotes.trim() || null,
                      });
                      setEvdFile(null);
                      setEvdNotes("");
                    } catch (err) {
                      setLocalError(
                        err instanceof Error ? err.message : "Failed to save evidence."
                      );
                    }
                  }}
                  className="space-y-2.5 rounded-xl border border-[#E3E8EE] p-4 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-semibold text-[#0A2540]">
                    <Paperclip className="h-3.5 w-3.5 text-[#1864F2]" />
                    Attach Supporting Evidence (SHA-256 Fingerprinted)
                  </div>
                  <select
                    value={evdType}
                    onChange={(e) => setEvdType(e.target.value as EvidenceType)}
                    className="w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-xs"
                  >
                    <option value="delivery_proof">Delivery Challan / POD</option>
                    <option value="purchase_order">Signed Purchase Order</option>
                    <option value="invoice_document">Tax Invoice Copy</option>
                    <option value="defect_notice">Defect Notice / Inspection</option>
                    <option value="payment_receipt">Bank Payment Advice</option>
                    <option value="udyam_certificate">Udyam Portal Certificate</option>
                  </select>
                  <input
                    type="file"
                    accept=".pdf,.txt,.png,.jpg,.jpeg"
                    onChange={async (e) => {
                      setLocalError(null);
                      const f = e.target.files?.[0];
                      if (!f) return;
                      if (f.size > MAX_EVIDENCE_UPLOAD_BYTES) {
                        e.target.value = "";
                        setEvdFile(null);
                        setLocalError("Evidence file exceeds the 10 MB size limit.");
                        return;
                      }
                      const lowerName = f.name.toLowerCase();
                      const ext = lowerName.includes(".")
                        ? `.${lowerName.split(".").pop()}`
                        : "";
                      if (
                        !ALLOWED_EVIDENCE_EXTS.has(ext) &&
                        !(f.type && ALLOWED_EVIDENCE_MIMES.has(f.type))
                      ) {
                        e.target.value = "";
                        setEvdFile(null);
                        setLocalError(
                          "Unsupported evidence file type. Allowed: .pdf, .txt, .png, .jpg, .jpeg."
                        );
                        return;
                      }
                      try {
                        const hash = await computeDocumentSha256(
                          new Uint8Array(await f.arrayBuffer())
                        );
                        setEvdFile({
                          name: f.name,
                          type: f.type || "application/octet-stream",
                          size: f.size,
                          hash,
                        });
                      } catch (err) {
                        e.target.value = "";
                        setEvdFile(null);
                        setLocalError(
                          err instanceof Error
                            ? err.message
                            : "Failed to read evidence file."
                        );
                      }
                    }}
                    className="w-full text-[11px]"
                  />
                  <input
                    type="text"
                    placeholder="Evidence note / reference"
                    value={evdNotes}
                    onChange={(e) => setEvdNotes(e.target.value)}
                    className="w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="submit"
                    disabled={isBusy}
                    className="cursor-pointer rounded-md bg-[#1864F2] px-3 py-1.5 font-semibold text-white hover:bg-[#1557D0] disabled:opacity-50"
                  >
                    Record Evidence
                  </button>
                </form>
              )}

              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#697386]">
                  Evidence Vault ({evidenceList.length})
                </h4>
                {evidenceList.map((ev) => (
                  <div
                    key={ev.id}
                    className="rounded-lg border border-[#E3E8EE] p-3 text-xs"
                  >
                    <div className="font-semibold text-[#0A2540]">
                      {ev.evidence_type.replace(/_/g, " ")} —{" "}
                      {ev.file_name ?? "Manual Note"}
                    </div>
                    {ev.sha256_hash && (
                      <div className="mt-0.5 font-mono text-[10px] text-[#697386]">
                        SHA-256: {ev.sha256_hash.slice(0, 24)}…
                      </div>
                    )}
                    {ev.notes && (
                      <div className="mt-1 text-[#425466]">
                        {readFieldEvidence(ev.notes) ? (
                          <EvidenceReview fields={readFieldEvidence(ev.notes)!} />
                        ) : (
                          ev.notes
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#697386]">
                  Audit Event Trail ({auditEvents.length})
                </h4>
                {auditEvents.map((evt) => (
                  <div
                    key={evt.id}
                    className="rounded-lg border border-[#E3E8EE] bg-[#F6F9FC] p-2.5 text-xs"
                  >
                    <div className="font-semibold text-[#0A2540]">{evt.summary}</div>
                    <div className="mt-0.5 text-[10px] text-[#697386]">
                      {evt.event_type} • {evt.actor_type} •{" "}
                      {evt.created_at.slice(0, 16).replace("T", " ")}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {drawerTab === "audit" && (
            <>
              {/* Vendor Eligibility Banner */}
              {invoice.vendor &&
                invoice.vendor.supplier_eligibility_status === "Pending_Verification" && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h4 className="text-xs font-semibold text-amber-900">
                          Supplier Udyam Verification Pending
                        </h4>
                        <p className="mt-1 text-xs text-amber-800">
                          {invoice.vendor.eligibility_reason}
                        </p>
                      </div>
                      {invoice.vendor.udyam_format_valid &&
                        (invoice.vendor.enterprise_tier === "Micro" ||
                          invoice.vendor.enterprise_tier === "Small") &&
                        (invoice.vendor.activity_type === "Manufacturing" ||
                          invoice.vendor.activity_type === "Service") && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={async () => {
                              setLocalError(null);
                              try {
                                await onVerifyVendor(invoice);
                              } catch (err) {
                                setLocalError(
                                  err instanceof Error
                                    ? err.message
                                    : "Failed to confirm supplier Udyam portal check."
                                );
                              }
                            }}
                            title="Confirm after manually checking the certificate on the official Udyam portal."
                            className="shrink-0 cursor-pointer rounded-md bg-amber-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                          >
                            Confirm Portal Check
                          </button>
                        )}
                    </div>
                  </div>
                )}

              {/* Legal State Machine Timeline */}
              <div>
                <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#697386]">
                  Legal State Machine Timeline
                </h4>
                <div className="space-y-4 border-l-2 border-[#E3E8EE] pl-4">
                  {timelineSteps.map((step) => (
                    <div key={step.label} className="relative">
                      <span
                        className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full ring-4 ring-white ${
                          step.tone === "danger"
                            ? "bg-[#DF1B41]"
                            : step.tone === "warn"
                              ? "bg-[#D97706]"
                              : step.tone === "ok"
                                ? "bg-[#0E9F6E]"
                                : step.tone === "accent"
                                  ? "bg-[#635BFF]"
                                  : "bg-[#94A3B8]"
                        }`}
                      />
                      <div className="text-xs font-semibold text-[#0A2540]">
                        {step.label}
                      </div>
                      <div className="mt-0.5 font-mono text-xs font-medium text-[#635BFF]">
                        {step.value}
                      </div>
                      <p className="mt-0.5 text-xs text-[#425466]">{step.detail}</p>
                    </div>
                  ))}
                </div>
              </div>

              {/* Sec. 16 Interest Split */}
              {allocation && (
                <div className="rounded-lg border border-[#E3E8EE] bg-[#F6F9FC] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold text-[#0A2540]">
                      Sec. 16 Compound Interest Estimate (Monthly Rests)
                    </h4>
                    <span className="font-mono text-xs font-semibold text-[#0A2540]">
                      {allocation.interest.rateStatus !== "unavailable" &&
                      allocation.interest.nominalAnnualRatePercent !== null &&
                      allocation.interest.effectiveAnnualizedRatePercent !== null
                        ? `${allocation.interest.nominalAnnualRatePercent.toFixed(2)}% nominal (${allocation.interest.effectiveAnnualizedRatePercent.toFixed(2)}% eff.)`
                        : "Unavailable (no verified RBI rate)"}
                    </span>
                  </div>
                  <div className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                    <div className="rounded border border-[#E3E8EE] bg-white p-2.5">
                      <div className="text-[#697386]">Actual Accrued (to As-Of)</div>
                      <div className="tabular-nums mt-1 font-mono text-sm font-semibold text-[#0A2540]">
                        {allocation.interest.actualAccruedInterest !== null
                          ? formatInr(allocation.interest.actualAccruedInterest)
                          : "Unavailable"}
                      </div>
                    </div>
                    <div className="rounded border border-[#E3E8EE] bg-white p-2.5">
                      <div className="text-[#697386]">Projected (+30d Estimate)</div>
                      <div className="tabular-nums mt-1 font-mono text-sm font-semibold text-[#D97706]">
                        {allocation.interest.projectedInterest !== null
                          ? formatInr(allocation.interest.projectedInterest)
                          : "Unavailable"}
                      </div>
                    </div>
                  </div>
                  <p className="mt-2 text-[11px] text-[#697386]">
                    Disallowed for income-tax deduction under Sec. 23, MSMED Act. Estimate
                    only; final adjudication rests with MSEFC.
                  </p>
                </div>
              )}

              {/* Defect Objection / Resolution Workflow */}
              {invoice.status !== "Paid" && (
                <div className="rounded-lg border border-[#E3E8EE] p-4">
                  <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[#0A2540]">
                    <Clock className="h-3.5 w-3.5 text-[#635BFF]" />
                    Sec. 2(b) Written Defect Objection Workflow
                  </h4>

                  {isDup && invoice.status !== "Disputed" ? (
                    <p className="mt-2 text-xs text-rose-300">
                      {DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG} New defect objections
                      cannot be logged on confirmed duplicates.
                    </p>
                  ) : invoice.status === "Disputed" ? (
                    <div className="mt-3 space-y-3">
                      <div className="rounded-md bg-amber-50 p-3 text-xs text-amber-900">
                        <div className="font-semibold">
                          Objection logged on{" "}
                          {formatShortDate(invoice.written_objection_date)}
                        </div>
                        {openObjection && (
                          <p className="mt-1 text-amber-800">{openObjection.reason}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="w-full sm:w-auto">
                          <label className="block text-[11px] font-medium text-[#425466]">
                            Supplier Defect Resolution Date
                          </label>
                          <input
                            type="date"
                            value={resolvedDate}
                            min={invoice.written_objection_date ?? invoice.delivery_date}
                            onChange={(e) => setResolvedDate(e.target.value)}
                            className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 font-mono text-xs text-[#0A2540] sm:w-auto"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={handleResolve}
                          className="w-full cursor-pointer rounded-md bg-[#635BFF] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#5248E5] disabled:opacity-50 sm:w-auto"
                        >
                          {isBusy ? "Updating..." : "Mark Defect Resolved"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={handleObjectionSubmit} className="mt-3 space-y-3">
                      <p className="text-[11px] text-[#697386]">
                        Must be logged within 15 days of delivery (
                        {formatShortDate(invoice.delivery_date)} to{" "}
                        {formatShortDate(maxObjectionDate)}). Postgres trigger enforces
                        Sec. 2(b) and rejects later objections.
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label className="block text-[11px] font-medium text-[#425466]">
                            Written Objection Date
                          </label>
                          <input
                            type="date"
                            value={objectionDate || invoice.delivery_date}
                            onChange={(e) => setObjectionDate(e.target.value)}
                            className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 font-mono text-xs text-[#0A2540]"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium text-[#425466]">
                            Reason / Rejection Note
                          </label>
                          <input
                            type="text"
                            placeholder="e.g. Dimensional defect on Lot #4"
                            value={objectionReason}
                            onChange={(e) => setObjectionReason(e.target.value)}
                            className="mt-1 w-full rounded-md border border-[#E3E8EE] px-2.5 py-1.5 text-xs text-[#0A2540]"
                          />
                        </div>
                      </div>
                      <button
                        type="submit"
                        disabled={isBusy}
                        className="cursor-pointer rounded-md border border-[#E3E8EE] bg-white px-3 py-1.5 text-xs font-semibold text-[#0A2540] hover:bg-[#F6F9FC] disabled:opacity-50"
                      >
                        Log Written Defect Objection
                      </button>
                    </form>
                  )}
                </div>
              )}

              {/* Mark Settled + Form 3CD Audit Note */}
              <div className="flex flex-col gap-3 rounded-lg border border-[#E3E8EE] bg-[#F6F9FC]/60 p-4">
                {isDup ? (
                  <div className="text-xs font-semibold text-rose-300">
                    {DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG}
                  </div>
                ) : invoice.status !== "Paid" ? (
                  <button
                    onClick={() => {
                      setPayAmount(String(balance.outstandingAmount));
                      setDrawerTab("payments");
                    }}
                  >
                    Record a payment already made
                  </button>
                ) : (
                  <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700">
                    <ShieldCheck className="h-4 w-4" />
                    Settled on {formatShortDate(invoice.paid_date)}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => onDownloadAuditNote(invoice)}
                  className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[#E3E8EE] bg-white px-3 py-2 text-xs font-semibold text-[#0A2540] hover:bg-[#F6F9FC]"
                >
                  <FileText className="h-3.5 w-3.5 text-[#635BFF]" />
                  Download Form 3CD Clause 22 &amp; Settlement Voucher (Draft)
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
