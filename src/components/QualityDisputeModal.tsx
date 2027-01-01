"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, MessageSquareWarning, X } from "lucide-react";
import { addDaysIso } from "@/lib/arbitrage";
import { formatShortDate } from "@/lib/formatters";
import {
  DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG,
  isActiveFinancialInvoice,
  isConfirmedDuplicate,
} from "@/lib/invoicePolicy";
import type { Invoice } from "@/lib/types";

interface QualityDisputeModalProps {
  isOpen: boolean;
  invoices: Invoice[];
  initialInvoice?: Invoice | null;
  asOfDate: string;
  isBusy: boolean;
  onClose: () => void;
  onLogObjection: (
    invoice: Invoice,
    objectionDate: string,
    reason: string
  ) => Promise<void>;
  onResolveObjection: (invoice: Invoice, resolvedDate: string) => Promise<void>;
}

export function QualityDisputeModal({
  isOpen,
  invoices,
  initialInvoice,
  asOfDate,
  isBusy,
  onClose,
  onLogObjection,
  onResolveObjection,
}: QualityDisputeModalProps) {
  const openInvoices = invoices.filter(
    (i) => i.status !== "Paid" && isActiveFinancialInvoice(i)
  );
  const [selectedId, setSelectedId] = useState<string>("");
  const [objectionDate, setObjectionDate] = useState<string>("");
  const [reason, setReason] = useState<string>("");
  const [resolvedDate, setResolvedDate] = useState<string>(asOfDate);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const target =
      initialInvoice ??
      openInvoices.find((i) => i.status === "Pending") ??
      openInvoices[0];
    setResolvedDate(asOfDate);
    setReason("");
    setErrorMsg(null);
    if (target) {
      setSelectedId(target.id);
      setObjectionDate(target.delivery_date);
    } else {
      setSelectedId("");
      setObjectionDate("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialInvoice, asOfDate]);

  if (!isOpen) return null;

  const targetInvoice = openInvoices.find((i) => i.id === selectedId) ?? openInvoices[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetInvoice) return;
    if (isConfirmedDuplicate(targetInvoice)) {
      setErrorMsg(DUPLICATE_FINANCIAL_ACTION_BLOCKED_MSG);
      return;
    }
    setErrorMsg(null);
    try {
      if (targetInvoice.status === "Disputed") {
        await onResolveObjection(targetInvoice, resolvedDate);
      } else {
        if (!reason.trim()) {
          setErrorMsg("Please enter a short description of the quality/quantity defect.");
          return;
        }
        await onLogObjection(
          targetInvoice,
          objectionDate || targetInvoice.delivery_date,
          reason.trim()
        );
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to update dispute.");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quality Dispute"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#040714]/75 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#080C21] text-white shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="flex items-center gap-2">
            <MessageSquareWarning className="h-4 w-4 text-amber-400" />
            <h3 className="text-base font-bold text-white">
              {targetInvoice?.status === "Disputed"
                ? "Resolve Quality Dispute"
                : "Log Written Quality Dispute"}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dispute modal"
            className="cursor-pointer rounded-lg p-1 text-[#94A3B8] hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5"
        >
          {errorMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 p-3 text-xs text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-[#CBD5E1]">
              Select Invoice
            </label>
            <select
              disabled={openInvoices.length === 0}
              value={targetInvoice?.id ?? ""}
              onChange={(e) => {
                const next = openInvoices.find((i) => i.id === e.target.value);
                setSelectedId(e.target.value);
                if (next) setObjectionDate(next.delivery_date);
                setErrorMsg(null);
              }}
              className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs text-white focus:border-[#7C3AED] focus:outline-none disabled:opacity-50"
            >
              {openInvoices.length === 0 ? (
                <option value="">No open active invoices available</option>
              ) : (
                openInvoices.map((inv) => (
                  <option key={inv.id} value={inv.id}>
                    {inv.invoice_number} — {inv.vendor?.name} ({inv.status})
                  </option>
                ))
              )}
            </select>
          </div>

          {targetInvoice?.status === "Disputed" ? (
            <div>
              <p className="mb-2 rounded-xl border border-sky-400/30 bg-sky-500/15 p-3 text-xs text-sky-200">
                Dispute logged on{" "}
                <strong>{formatShortDate(targetInvoice.written_objection_date)}</strong>.
                Setting the resolution date starts the 45-day clock cleanly.
              </p>
              <label className="block text-xs font-semibold text-[#CBD5E1]">
                Defect Resolved Date
              </label>
              <input
                type="date"
                required
                min={targetInvoice.written_objection_date ?? targetInvoice.delivery_date}
                value={resolvedDate}
                onChange={(e) => setResolvedDate(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white"
              />
            </div>
          ) : (
            targetInvoice && (
              <>
                <div>
                  <label className="block text-xs font-semibold text-[#CBD5E1]">
                    Written Objection Date
                  </label>
                  <input
                    type="date"
                    required
                    value={objectionDate}
                    onChange={(e) => setObjectionDate(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white"
                  />
                  <p className="mt-1 text-[11px] text-[#94A3B8]">
                    Must be within 15 days of delivery (
                    {formatShortDate(targetInvoice.delivery_date)} to{" "}
                    {formatShortDate(addDaysIso(targetInvoice.delivery_date, 15))}).
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#CBD5E1]">
                    Defect Reason
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Surface tolerance defect on batch #4"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs text-white placeholder-[#64748B]"
                  />
                </div>
              </>
            )
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-xl border border-white/15 bg-white/[0.06] px-4 py-2 text-xs font-semibold text-[#CBD5E1] hover:bg-white/10"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isBusy || !targetInvoice}
              className="arthnex-btn-primary cursor-pointer rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-50"
            >
              {isBusy
                ? "Updating..."
                : targetInvoice?.status === "Disputed"
                  ? "Mark Defect Resolved"
                  : "Pause Clock & Log Dispute"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
