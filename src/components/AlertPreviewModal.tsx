"use client";

import { useState } from "react";
import { Bell, CheckCircle2, Mail, Send, X } from "lucide-react";
import { diffDaysIso } from "@/lib/arbitrage";
import { formatInr, formatShortDate } from "@/lib/formatters";
import { isActiveFinancialInvoice } from "@/lib/invoicePolicy";
import { computeInvoiceBalance } from "@/lib/paymentLedger";
import type { Invoice } from "@/lib/types";

interface AlertPreviewModalProps {
  isOpen: boolean;
  invoices: Invoice[];
  asOfDate: string;
  taxSlabRate: number;
  isSandboxActive: boolean;
  onClose: () => void;
  onTriggerAlerts: () => Promise<{
    recipient: string;
    sentCount: number;
    skippedCount: number;
    failedCount: number;
    sent: Array<{ invoiceNumber: string; tier: string }>;
    failed: Array<{
      invoiceNumber: string;
      error: string;
      failureCategory?: string;
      retryable?: boolean;
      httpStatus?: number;
    }>;
  }>;
}

export function AlertPreviewModal({
  isOpen,
  invoices,
  asOfDate,
  taxSlabRate,
  isSandboxActive,
  onClose,
  onTriggerAlerts,
}: AlertPreviewModalProps) {
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{
    recipient: string;
    sentCount: number;
    skippedCount: number;
    failedCount: number;
    sent: Array<{ invoiceNumber: string; tier: string }>;
    failed: Array<{
      invoiceNumber: string;
      error: string;
      failureCategory?: string;
      retryable?: boolean;
      httpStatus?: number;
    }>;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!isOpen) return null;

  const eligiblePending = invoices
    .filter(
      (i) =>
        isActiveFinancialInvoice(i) &&
        i.status === "Pending" &&
        i.vendor?.is_43bh_eligible &&
        i.final_statutory_payment_deadline
    )
    .map((inv) => {
      const bal = computeInvoiceBalance(inv, inv.payments);
      const daysLeft = diffDaysIso(asOfDate, inv.final_statutory_payment_deadline!);
      const tier =
        daysLeft <= 5 && !inv.alert_5d_sent
          ? "5-Day Critical"
          : daysLeft > 5 && daysLeft <= 15 && !inv.alert_15d_sent
            ? "15-Day Warning"
            : null;
      return { inv, daysLeft, tier, outstandingAmount: bal.outstandingAmount };
    })
    .filter((row) => row.daysLeft <= 15 && row.outstandingAmount > 0);

  const handleSend = async () => {
    setSending(true);
    setErrorMsg(null);
    setResult(null);
    try {
      const res = await onTriggerAlerts();
      setResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Alert dispatch failed.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Brevo Alert Check"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#040714]/75 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#080C21] text-white shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-[#A78BFA]" />
            <h3 className="text-base font-semibold text-white">
              Idempotent Brevo 15-Day & 5-Day Alert Check
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close alerts modal"
            className="cursor-pointer rounded-md p-1 text-[#94A3B8] hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          <p className="text-xs text-[#CBD5E1]">
            Evaluates eligible pending invoices against As-Of date{" "}
            <span className="font-mono font-semibold text-white">{asOfDate}</span>. Uses
            atomic claim locks in Supabase so concurrent or repeat checks never send
            duplicate emails.
          </p>

          <div className="divide-y divide-white/10 rounded-xl border border-white/10 bg-white/[0.03]">
            {eligiblePending.length === 0 ? (
              <div className="p-4 text-center text-xs text-[#94A3B8]">
                No eligible pending invoices fall within the 15-day window as of{" "}
                {asOfDate}.
              </div>
            ) : (
              eligiblePending.map(({ inv, daysLeft, tier, outstandingAmount }) => (
                <div
                  key={inv.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs sm:flex-nowrap sm:gap-3"
                >
                  <div>
                    <div className="font-semibold text-white">
                      {inv.vendor?.name} ({inv.invoice_number})
                    </div>
                    <div className="text-[#94A3B8]">
                      Due {formatShortDate(inv.final_statutory_payment_deadline)} (
                      {daysLeft}d) • Outstanding: {formatInr(outstandingAmount)} • Est.
                      Tax Impact: {formatInr(outstandingAmount * (taxSlabRate / 100))}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      tier === "5-Day Critical"
                        ? "bg-rose-500/15 text-rose-300"
                        : tier === "15-Day Warning"
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-emerald-500/15 text-emerald-300"
                    }`}
                  >
                    {tier ?? "Already Sent"}
                  </span>
                </div>
              ))
            )}
          </div>

          {isSandboxActive ? (
            <div className="flex items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3 py-2 text-xs text-amber-200">
              <Mail className="h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span>
                Outbound Brevo email alerts are disabled in the public Judge Demo sandbox.
                This preview is read-only.
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-[#CBD5E1]">
              <Mail className="h-3.5 w-3.5 shrink-0 text-[#A78BFA]" />
              <span>
                Alerts are delivered exclusively to the server-configured{" "}
                <span className="font-mono font-semibold text-white">
                  ALERT_RECIPIENT_EMAIL
                </span>
                .
              </span>
            </div>
          )}

          {errorMsg && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/15 p-3 text-xs text-rose-200">
              {errorMsg}
            </div>
          )}

          {result && (
            <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/15 p-3 text-xs text-emerald-200">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4 text-emerald-300" />
                Sent {result.sentCount} alert(s) to {result.recipient} • Skipped{" "}
                {result.skippedCount} • Failed {result.failedCount}
              </div>
              {result.sent.length > 0 && (
                <div className="mt-1 text-[11px]">
                  Dispatched:{" "}
                  {result.sent.map((s) => `${s.invoiceNumber} (${s.tier})`).join(", ")}
                </div>
              )}
              {result.failed.length > 0 && (
                <div className="mt-1 text-[11px] text-rose-300">
                  {result.failed
                    .map((f) => {
                      const cat = f.failureCategory
                        ? ` [${f.failureCategory}${f.retryable ? ", retryable" : ""}${f.httpStatus ? ` HTTP ${f.httpStatus}` : ""}]`
                        : "";
                      return `${f.invoiceNumber}: ${f.error}${cat}`;
                    })
                    .join("; ")}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-xl border border-white/15 bg-white/[0.06] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/10"
            >
              Close
            </button>
            <button
              type="button"
              disabled={sending || isSandboxActive}
              onClick={() => void handleSend()}
              className="arthnex-btn-primary inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {isSandboxActive
                ? "Disabled in Demo Sandbox"
                : sending
                  ? "Dispatching..."
                  : "Dispatch Eligible Alerts via Brevo"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
