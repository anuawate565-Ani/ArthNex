"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  Link2,
  PackageCheck,
  Plus,
  ShoppingCart,
} from "lucide-react";
import { formatInr, formatShortDate } from "@/lib/formatters";
import {
  getDuplicateDisplayLabel,
  isActiveFinancialInvoice,
  isInvoiceLinkedToPoScoped,
} from "@/lib/invoicePolicy";
import {
  derivePurchaseOrderLifecycleStatus,
  matchInvoiceToPurchaseOrder,
  suggestPurchaseOrderForInvoice,
} from "@/lib/poMatching";
import type { Invoice, PurchaseOrder, Vendor } from "@/lib/types";
import { AnimatedNumber } from "./AnimatedNumber";

interface PurchaseOrdersViewProps {
  purchaseOrders: PurchaseOrder[];
  invoices: Invoice[];
  vendors: Vendor[];
  isBusy: boolean;
  searchQuery?: string;
  onClearSearch?: () => void;
  onCreatePurchaseOrder: (input: {
    vendorId: string;
    poNumber: string;
    poDate: string;
    agreedCreditDays: number | null;
    subtotal: number;
    taxAmount: number;
    totalAmount: number;
    notes: string;
    lineDescription: string;
    quantity: number;
    unitPrice: number;
    taxRate: number;
  }) => Promise<void>;
  onLinkInvoiceToPo: (invoice: Invoice, po: PurchaseOrder) => Promise<void>;
  onInspectInvoice: (invoice: Invoice) => void;
}

type PoFilter = "all" | "matched" | "mismatch" | "pending";

const MATCH_BADGE: Record<string, string> = {
  matched: "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/35",
  partial_mismatch: "bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/35",
  mismatch: "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/35",
  unmatched: "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15",
};

export function PurchaseOrdersView({
  purchaseOrders,
  invoices,
  vendors,
  isBusy,
  searchQuery = "",
  onClearSearch,
  onCreatePurchaseOrder,
  onLinkInvoiceToPo,
  onInspectInvoice,
}: PurchaseOrdersViewProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [filter, setFilter] = useState<PoFilter>("all");
  const [selectedPoId, setSelectedPoId] = useState<string | null>(null);

  const [vendorId, setVendorId] = useState(vendors[0]?.id ?? "");
  const [poNumber, setPoNumber] = useState("");
  const [poDate, setPoDate] = useState("2027-03-01");
  const [creditDays, setCreditDays] = useState("45");
  const [lineDescription, setLineDescription] = useState("");
  const [quantity, setQuantity] = useState("100");
  const [unitPrice, setUnitPrice] = useState("1000");
  const [taxRate, setTaxRate] = useState("18");
  const [notes, setNotes] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearchFiltered = normalizedQuery.length > 0;

  const unlinkedInvoices = invoices.filter((i) => {
    if (!isActiveFinancialInvoice(i) || i.po_id) return false;
    if (!isSearchFiltered) return true;
    return (
      i.invoice_number.toLowerCase().includes(normalizedQuery) ||
      (i.vendor?.name ?? "").toLowerCase().includes(normalizedQuery) ||
      (i.vendor?.udyam_number ?? "").toLowerCase().includes(normalizedQuery)
    );
  });

  // Enrich each PO strictly with same-company, same-vendor ACTIVE invoices from the
  // full invoice set so linked PO billed totals and match scores never drift when a
  // global search query is active. Search filtering is applied consistently to POs below.
  const allPoSummaries = purchaseOrders.map((po) => {
    const linkedAllScoped = invoices.filter((i) => isInvoiceLinkedToPoScoped(i, po));
    const linked = linkedAllScoped.filter(isActiveFinancialInvoice);
    const linkedDuplicates = linkedAllScoped.filter((i) => !isActiveFinancialInvoice(i));
    const crossVendorBadLinks = invoices.filter(
      (i) => i.po_id === po.id && !isInvoiceLinkedToPoScoped(i, po)
    );
    const billedTotal = linked.reduce((s, i) => s + Number(i.amount), 0);
    const variance = Math.round((billedTotal - Number(po.total_amount)) * 100) / 100;
    const matchResults = linked.map((inv) => ({
      invoice: inv,
      result: matchInvoiceToPurchaseOrder({
        invoice: inv,
        purchaseOrder: po,
        poLineItems: po.line_items,
        invoiceLineItems: inv.line_items,
      }),
    }));

    let category: "matched" | "mismatch" | "pending" = "pending";
    let score = 0;
    let hasMismatch = false;
    if (linked.length > 0) {
      hasMismatch =
        matchResults.some(
          (m) => m.result.status === "mismatch" || m.result.status === "partial_mismatch"
        ) || Math.abs(variance) > 1;
      category = hasMismatch ? "mismatch" : "matched";
      score = Math.round(
        matchResults.reduce((s, m) => s + m.result.score, 0) / matchResults.length
      );
    }

    const lifecycleStatus = derivePurchaseOrderLifecycleStatus({
      po,
      linkedActiveCount: linked.length,
      billedTotal,
      hasMismatch,
    });

    return {
      po,
      linked,
      linkedDuplicates,
      crossVendorBadLinks,
      billedTotal,
      variance,
      matchResults,
      category,
      score,
      lifecycleStatus,
    };
  });

  const poSummaries = isSearchFiltered
    ? allPoSummaries.filter(
        (s) =>
          s.po.po_number.toLowerCase().includes(normalizedQuery) ||
          (s.po.vendor?.name ?? "").toLowerCase().includes(normalizedQuery) ||
          (s.po.vendor?.udyam_number ?? "").toLowerCase().includes(normalizedQuery) ||
          (s.po.notes ?? "").toLowerCase().includes(normalizedQuery) ||
          s.linked.some((i) =>
            i.invoice_number.toLowerCase().includes(normalizedQuery)
          ) ||
          s.linkedDuplicates.some((i) =>
            i.invoice_number.toLowerCase().includes(normalizedQuery)
          )
      )
    : allPoSummaries;

  const scopedPoCount = poSummaries.length;
  const matchedCount = poSummaries.filter((s) => s.category === "matched").length;
  const mismatchCount = poSummaries.filter((s) => s.category === "mismatch").length;
  const pendingCount = poSummaries.filter((s) => s.category === "pending").length;
  const totalPoValue = poSummaries.reduce((s, p) => s + Number(p.po.total_amount), 0);

  const filteredPos = poSummaries.filter((s) =>
    filter === "all" ? true : s.category === filter
  );

  const activeSummary =
    poSummaries.find((s) => s.po.id === selectedPoId) ??
    poSummaries.find((s) => s.category === "mismatch") ??
    poSummaries[0] ??
    null;

  // PO Value Trend points from displayed (search-scoped) POs sorted chronologically
  const trendPos = [...poSummaries]
    .map((s) => s.po)
    .sort((a, b) => a.po_date.localeCompare(b.po_date))
    .map((p) => ({
      label: p.po_number.replace(/^PO-/i, ""),
      val: Number(p.total_amount),
    }));
  const maxTrend = Math.max(100000, ...trendPos.map((t) => t.val));

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const activeVendorId = vendorId || vendors[0]?.id || "";
    if (!activeVendorId) {
      setFormError("Select a supplier before creating a Purchase Order.");
      return;
    }
    if (!poNumber.trim()) {
      setFormError("PO Number is required.");
      return;
    }
    const qtyNum = Number(quantity);
    const rateNum = Number(unitPrice);
    const taxPct = Number(taxRate);
    if (
      !Number.isFinite(qtyNum) ||
      qtyNum <= 0 ||
      !Number.isFinite(rateNum) ||
      rateNum < 0
    ) {
      setFormError("Enter a valid positive quantity and non-negative unit price.");
      return;
    }
    if (!Number.isFinite(taxPct) || taxPct < 0 || taxPct > 100) {
      setFormError("Enter a valid GST/tax percentage (0–100).");
      return;
    }

    const parsedCredit = creditDays.trim() === "" ? null : Number(creditDays);
    if (
      parsedCredit !== null &&
      (!Number.isInteger(parsedCredit) || parsedCredit < 0 || parsedCredit > 365)
    ) {
      setFormError("Credit days must be an integer between 0 and 365.");
      return;
    }

    const subtotal = Math.round(qtyNum * rateNum * 100) / 100;
    const taxAmount = Math.round(((subtotal * taxPct) / 100) * 100) / 100;
    const totalAmount = Math.round((subtotal + taxAmount) * 100) / 100;
    if (totalAmount <= 0) {
      setFormError("PO total amount must be greater than 0.");
      return;
    }

    try {
      await onCreatePurchaseOrder({
        vendorId: activeVendorId,
        poNumber: poNumber.trim(),
        poDate,
        agreedCreditDays: parsedCredit,
        subtotal,
        taxAmount,
        totalAmount,
        notes: notes.trim(),
        lineDescription: lineDescription.trim() || `Supply under ${poNumber.trim()}`,
        quantity: qtyNum,
        unitPrice: rateNum,
        taxRate: taxPct,
      });
      setPoNumber("");
      setLineDescription("");
      setNotes("");
      setShowCreateForm(false);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Could not create Purchase Order."
      );
    }
  };

  return (
    <div className="animate-page-enter space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-white">
            <ShoppingCart className="h-6 w-6 text-[#A78BFA]" />
            Purchase Orders &amp; 3-Way Match
          </h1>
          <p className="mt-0.5 text-sm text-[#94A3B8]">
            Compare billed quantities, rates, tax totals, and credit terms against signed
            POs.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateForm((v) => !v)}
          className="arthnex-btn-primary inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold sm:w-auto"
        >
          <Plus className="h-4 w-4" />
          {showCreateForm ? "Cancel New PO" : "New Purchase Order"}
        </button>
      </div>

      {/* Search-scope banner when global search filters Purchase Orders */}
      {isSearchFiltered && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-xl border border-[#8B5CF6]/40 bg-[#6D28D9]/15 px-3.5 py-2.5 text-xs text-[#E2E8F0] sm:flex-row sm:items-center sm:justify-between"
        >
          <span>
            Purchase Orders filtered by{" "}
            <strong className="text-white">&quot;{searchQuery.trim()}&quot;</strong> —
            showing{" "}
            <strong className="tabular-nums text-white">
              {scopedPoCount} of {purchaseOrders.length}
            </strong>{" "}
            PO(s). KPI cards, totals, percentages, and chart below reflect only matching
            POs; linked invoice totals for each shown PO remain complete across the
            workspace.
          </span>
          {onClearSearch && (
            <button
              type="button"
              onClick={onClearSearch}
              className="shrink-0 cursor-pointer rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-white/20"
            >
              Clear search
            </button>
          )}
        </div>
      )}

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#6366F1]/15 text-[#A78BFA] ring-1 ring-[#6366F1]/30">
              <ClipboardCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">
                {isSearchFiltered ? "Matching POs" : "Total POs"}
              </div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={scopedPoCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="tabular-nums mt-2 text-xs text-[#94A3B8]">
            {isSearchFiltered ? "Filtered PO Value:" : "Total PO Value:"}{" "}
            <span className="text-white">{formatInr(totalPoValue)}</span>
          </div>
        </div>

        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">
              <CheckCircle2 className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Matched (100%)</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={matchedCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-emerald-300">
            {scopedPoCount > 0
              ? `${Math.round((matchedCount / scopedPoCount) * 100)}% of ${isSearchFiltered ? "matching" : "total"}`
              : `0% of ${isSearchFiltered ? "matching" : "total"}`}
          </div>
        </div>

        <div className="saas-card saas-card-interactive border-rose-500/30 p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/30">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Mismatch</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={mismatchCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-rose-300">
            {scopedPoCount > 0
              ? `${Math.round((mismatchCount / scopedPoCount) * 100)}% of ${isSearchFiltered ? "matching" : "total"}`
              : `0% of ${isSearchFiltered ? "matching" : "total"}`}
          </div>
        </div>

        <div className="saas-card saas-card-interactive p-4 sm:p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
              <PackageCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs text-[#94A3B8]">Pending POs</div>
              <div className="text-2xl font-bold text-white">
                <AnimatedNumber
                  value={pendingCount}
                  formatter={(n) => String(Math.round(n))}
                />
              </div>
            </div>
          </div>
          <div className="mt-2 text-xs text-amber-300">
            Awaiting invoice link • {unlinkedInvoices.length}{" "}
            {isSearchFiltered ? "matching " : ""}invoice(s) unlinked
          </div>
        </div>
      </div>

      {/* Create PO Form */}
      {showCreateForm && (
        <form
          onSubmit={handleCreate}
          className="saas-card space-y-4 border border-[#7C3AED]/45 p-5"
        >
          <h2 className="text-sm font-bold text-white">
            Create Purchase Order (Sandbox / Workspace)
          </h2>
          {formError && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
              {formError}
            </div>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">
                Supplier *
              </label>
              <select
                value={vendorId || vendors[0]?.id || ""}
                onChange={(e) => setVendorId(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs text-white focus:border-[#7C3AED] focus:outline-none"
              >
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">
                PO Number *
              </label>
              <input
                type="text"
                placeholder="e.g. PO-2027-0205"
                value={poNumber}
                onChange={(e) => setPoNumber(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">
                PO Date *
              </label>
              <input
                type="date"
                value={poDate}
                onChange={(e) => setPoDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">
                Agreed Credit Days
              </label>
              <input
                type="number"
                min={0}
                max={365}
                value={creditDays}
                onChange={(e) => setCreditDays(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-[#CBD5E1]">
                Primary Item / Scope Description
              </label>
              <input
                type="text"
                placeholder="e.g. CNC Machined Aluminum Flanges"
                value={lineDescription}
                onChange={(e) => setLineDescription(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">Quantity</label>
              <input
                type="number"
                step="any"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#CBD5E1]">
                Unit Price (INR) &amp; GST %
              </label>
              <div className="mt-1 flex gap-2">
                <input
                  type="number"
                  step="any"
                  value={unitPrice}
                  onChange={(e) => setUnitPrice(e.target.value)}
                  className="w-2/3 rounded-xl border border-white/15 bg-white/[0.06] px-2.5 py-2 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
                />
                <input
                  type="number"
                  step="any"
                  value={taxRate}
                  onChange={(e) => setTaxRate(e.target.value)}
                  className="w-1/3 rounded-xl border border-white/15 bg-white/[0.06] px-2.5 py-2 font-mono text-xs text-white focus:border-[#7C3AED] focus:outline-none"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              type="text"
              placeholder="Optional internal PO notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full max-w-md rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs text-white placeholder-[#64748B] focus:border-[#7C3AED] focus:outline-none"
            />
            <button
              type="submit"
              disabled={isBusy}
              className="arthnex-btn-primary cursor-pointer rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-50"
            >
              {isBusy ? "Saving..." : "Save Purchase Order"}
            </button>
          </div>
        </form>
      )}

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "all", label: "All POs", count: scopedPoCount },
            { id: "matched", label: "Matched", count: matchedCount },
            { id: "mismatch", label: "Mismatch", count: mismatchCount },
            { id: "pending", label: "Pending", count: pendingCount },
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

      {/* Main Grid: Table + Visuals (8) + 3-Way Match Inspector (4) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        <div className="min-w-0 space-y-5 xl:col-span-8">
          <div className="saas-card overflow-hidden">
            {/* Low #23: Mobile card view alongside desktop table */}
            <div className="divide-y divide-white/10 md:hidden">
              {filteredPos.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-[#94A3B8]">
                  {isSearchFiltered
                    ? `No purchase orders match "${searchQuery.trim()}"${filter !== "all" ? ` under the ${filter} filter` : ""}.`
                    : "No purchase orders match the selected filter."}
                </div>
              ) : (
                filteredPos.map((item) => {
                  const isSel = activeSummary?.po.id === item.po.id;
                  const matchCls =
                    item.category === "matched"
                      ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/35"
                      : item.category === "mismatch"
                        ? "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/35"
                        : "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15";
                  return (
                    <div
                      key={`mob-${item.po.id}`}
                      onClick={() => setSelectedPoId(item.po.id)}
                      className={`space-y-2 p-4 text-xs transition ${
                        isSel ? "bg-[#6D28D9]/15" : ""
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-white">
                          {item.po.po_number}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${matchCls}`}
                        >
                          {item.linked.length > 0 ? `${item.score}%` : "Unlinked"}
                        </span>
                      </div>
                      <div className="text-[#CBD5E1]">
                        {item.po.vendor?.name ?? "Supplier"} •{" "}
                        {formatShortDate(item.po.po_date)}
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-[#94A3B8]">
                        <span>PO: {formatInr(Number(item.po.total_amount))}</span>
                        <span>Billed: {formatInr(item.billedTotal)}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-[#CBD5E1]">
                          {item.lifecycleStatus}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (item.linked[0]) onInspectInvoice(item.linked[0]);
                            else setSelectedPoId(item.po.id);
                          }}
                          className="rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-white"
                        >
                          {item.linked[0]
                            ? item.category === "mismatch"
                              ? "Review & Audit"
                              : "View Details"
                            : "Inspect PO"}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 bg-white/[0.03] text-[#94A3B8]">
                    <th className="px-5 py-3 font-semibold">PO #</th>
                    <th className="px-4 py-3 font-semibold">Vendor &amp; Terms</th>
                    <th className="px-4 py-3 text-right font-semibold">PO Value</th>
                    <th className="px-4 py-3 text-right font-semibold">Billed Value</th>
                    <th className="px-4 py-3 font-semibold">Match</th>
                    <th className="px-4 py-3 font-semibold">Status</th>
                    <th className="px-5 py-3 text-right font-semibold">Next Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {filteredPos.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-5 py-10 text-center text-[#94A3B8]">
                        {isSearchFiltered
                          ? `No purchase orders match "${searchQuery.trim()}"${filter !== "all" ? ` under the ${filter} filter` : ""}.`
                          : "No purchase orders match the selected filter."}
                      </td>
                    </tr>
                  ) : (
                    filteredPos.map((item) => {
                      const isSel = activeSummary?.po.id === item.po.id;
                      const matchCls =
                        item.category === "matched"
                          ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/35"
                          : item.category === "mismatch"
                            ? "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/35"
                            : "bg-white/10 text-[#CBD5E1] ring-1 ring-white/15";

                      return (
                        <tr
                          key={item.po.id}
                          onClick={() => setSelectedPoId(item.po.id)}
                          className={`cursor-pointer transition hover:bg-white/[0.05] ${
                            isSel ? "bg-[#6D28D9]/15" : ""
                          }`}
                        >
                          <td className="whitespace-nowrap px-5 py-3.5 font-mono font-semibold text-white">
                            {item.po.po_number}
                          </td>
                          <td className="px-4 py-3.5">
                            <div className="font-semibold text-white">
                              {item.po.vendor?.name ?? "Supplier"}
                            </div>
                            <div className="text-[11px] text-[#94A3B8]">
                              {formatShortDate(item.po.po_date)} •{" "}
                              {item.po.agreed_credit_days !== null
                                ? `${item.po.agreed_credit_days}d terms`
                                : "Unwritten terms"}
                            </div>
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-white">
                            {formatInr(Number(item.po.total_amount))}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-4 py-3.5 text-right font-semibold text-[#CBD5E1]">
                            {formatInr(item.billedTotal)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5">
                            <span
                              className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${matchCls}`}
                            >
                              {item.linked.length > 0 ? `${item.score}%` : "Unlinked"}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5">
                            <span className="rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-medium text-[#CBD5E1]">
                              {item.lifecycleStatus}
                            </span>
                          </td>
                          <td
                            className="whitespace-nowrap px-5 py-3.5 text-right"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {item.linked[0] ? (
                              <button
                                type="button"
                                onClick={() => onInspectInvoice(item.linked[0])}
                                className={
                                  item.category === "mismatch"
                                    ? "arthnex-btn-primary cursor-pointer rounded-lg px-3 py-1.5 text-[11px] font-semibold"
                                    : "cursor-pointer rounded-lg border border-white/15 bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-white/10"
                                }
                              >
                                {item.category === "mismatch"
                                  ? "Review & Audit"
                                  : "View Details"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setSelectedPoId(item.po.id)}
                                className="cursor-pointer rounded-lg border border-white/15 bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-[#CBD5E1] hover:bg-white/10"
                              >
                                Inspect PO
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
          </div>

          {/* 3-Way Match Flow + PO Value Trend */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="saas-card p-5">
              <h2 className="text-sm font-semibold text-white">3-Way Match Overview</h2>
              <p className="mt-1 text-xs text-[#94A3B8]">
                Deterministic verification across PO, Goods Receipt, and Supplier Bill.
              </p>
              <div className="mt-5 flex items-center justify-between gap-2">
                <div className="flex flex-col items-center text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#8B5CF6]/40 bg-[#6D28D9]/20 text-[#C084FC]">
                    <ClipboardCheck className="h-5 w-5" />
                  </div>
                  <span className="mt-2 text-[11px] font-medium text-[#CBD5E1]">
                    Purchase Order
                  </span>
                </div>
                <span className="h-px flex-1 bg-gradient-to-r from-[#8B5CF6] to-emerald-400" />
                <div className="flex flex-col items-center text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-400/40 bg-emerald-500/15 text-emerald-300">
                    <PackageCheck className="h-5 w-5" />
                  </div>
                  <span className="mt-2 text-[11px] font-medium text-[#CBD5E1]">
                    Goods Receipt
                  </span>
                </div>
                <span className="h-px flex-1 bg-gradient-to-r from-emerald-400 to-[#38BDF8]" />
                <div className="flex flex-col items-center text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-sky-400/40 bg-sky-500/15 text-sky-300">
                    <FileText className="h-5 w-5" />
                  </div>
                  <span className="mt-2 text-[11px] font-medium text-[#CBD5E1]">
                    Invoice (Bill)
                  </span>
                </div>
              </div>
            </div>

            <div className="saas-card p-5">
              <h2 className="text-sm font-semibold text-white">PO Value Distribution</h2>
              {trendPos.length === 0 ? (
                <div className="mt-6 text-xs text-[#94A3B8]">No POs recorded yet.</div>
              ) : (
                <div className="mt-4 space-y-2.5">
                  {trendPos.slice(0, 4).map((pt) => {
                    const w = Math.max(8, Math.round((pt.val / maxTrend) * 100));
                    return (
                      <div key={pt.label} className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-mono text-[#CBD5E1]">{pt.label}</span>
                          <span className="tabular-nums font-semibold text-white">
                            {formatInr(pt.val)}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#6D28D9] to-[#38BDF8]"
                            style={{ width: `${w}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Right Column: 3-Way Match Inspector & Unlinked Invoices */}
        <div className="min-w-0 space-y-5 xl:col-span-4">
          {activeSummary && (
            <div className="saas-card p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-white">
                  3-Way Match ({activeSummary.po.po_number})
                </h2>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                    activeSummary.category === "matched"
                      ? "bg-emerald-500/15 text-emerald-300"
                      : activeSummary.category === "mismatch"
                        ? "bg-rose-500/15 text-rose-300"
                        : "bg-white/10 text-[#CBD5E1]"
                  }`}
                >
                  {activeSummary.category === "matched"
                    ? "Matched"
                    : activeSummary.category === "mismatch"
                      ? "Variance"
                      : "Pending"}
                </span>
              </div>

              <div className="mt-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">PO Authorized Value</span>
                  <span className="tabular-nums font-bold text-white">
                    {formatInr(Number(activeSummary.po.total_amount))}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">Total Billed</span>
                  <span className="tabular-nums font-bold text-white">
                    {formatInr(activeSummary.billedTotal)}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="text-[#94A3B8]">Variance</span>
                  <span
                    className={`tabular-nums font-bold ${
                      Math.abs(activeSummary.variance) <= 1
                        ? "text-emerald-300"
                        : "text-amber-300"
                    }`}
                  >
                    {activeSummary.variance > 0
                      ? `+${formatInr(activeSummary.variance)}`
                      : formatInr(activeSummary.variance)}
                  </span>
                </div>
              </div>

              {activeSummary.po.line_items && activeSummary.po.line_items.length > 0 && (
                <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.02] p-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[#94A3B8]">
                    Ordered Line Items
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {activeSummary.po.line_items.map((li) => (
                      <div
                        key={li.id}
                        className="flex items-center justify-between gap-2 text-xs text-[#E2E8F0]"
                      >
                        <span className="truncate">
                          {li.description} ({li.quantity} {li.unit ?? "NOS"})
                        </span>
                        <span className="tabular-nums shrink-0 font-mono font-semibold text-white">
                          {formatInr(Number(li.line_total))}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-4 space-y-2">
                {activeSummary.matchResults.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/15 px-3 py-3 text-xs text-[#94A3B8]">
                    No invoices linked to this PO yet.
                  </div>
                ) : (
                  activeSummary.matchResults.map(({ invoice: inv, result }) => (
                    <div
                      key={inv.id}
                      className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-white">
                          {inv.invoice_number}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            MATCH_BADGE[result.status] ?? MATCH_BADGE.unmatched
                          }`}
                        >
                          {result.status.replace(/_/g, " ")} ({result.score}%)
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-[#94A3B8]">{result.summary}</p>
                      <button
                        type="button"
                        onClick={() => onInspectInvoice(inv)}
                        className="mt-2 cursor-pointer rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-[#A78BFA] hover:bg-white/10 hover:text-white"
                      >
                        Open Full Invoice Audit →
                      </button>
                    </div>
                  ))
                )}
              </div>

              {(activeSummary.linkedDuplicates.length > 0 ||
                activeSummary.crossVendorBadLinks.length > 0) && (
                <div className="mt-4 space-y-2 border-t border-white/10 pt-3">
                  {activeSummary.linkedDuplicates.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-semibold">
                          {inv.invoice_number}
                        </span>{" "}
                        — {getDuplicateDisplayLabel(inv.duplicate_status)} (excluded from
                        PO billed total &amp; match score)
                      </div>
                      <button
                        type="button"
                        onClick={() => onInspectInvoice(inv)}
                        className="shrink-0 cursor-pointer font-semibold underline"
                      >
                        Audit
                      </button>
                    </div>
                  ))}
                  {activeSummary.crossVendorBadLinks.map((inv) => (
                    <div
                      key={`xv-${inv.id}`}
                      className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-semibold">
                          {inv.invoice_number}
                        </span>{" "}
                        ({inv.vendor?.name ?? inv.vendor_id}) — Pre-existing cross-vendor
                        PO reference flagged (excluded from PO billed total)
                      </div>
                      <button
                        type="button"
                        onClick={() => onInspectInvoice(inv)}
                        className="shrink-0 cursor-pointer font-semibold underline"
                      >
                        Audit
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {unlinkedInvoices.length > 0 && purchaseOrders.length > 0 && (
            <div className="saas-card p-5">
              <h2 className="text-sm font-bold text-white">
                Unlinked Invoices — PO Suggestions
              </h2>
              {linkError && (
                <div className="mt-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
                  {linkError}
                </div>
              )}
              <div className="mt-3 space-y-2">
                {unlinkedInvoices.map((inv) => {
                  const suggestion = suggestPurchaseOrderForInvoice(inv, purchaseOrders);
                  return (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-mono font-semibold text-white">
                          {inv.invoice_number}
                        </div>
                        <div className="truncate text-[11px] text-[#94A3B8]">
                          {inv.vendor?.name} • {formatInr(Number(inv.amount))}
                        </div>
                      </div>
                      {suggestion ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setLinkError(null);
                            void onLinkInvoiceToPo(inv, suggestion).catch((err) => {
                              setLinkError(
                                err instanceof Error
                                  ? err.message
                                  : "Could not link invoice to PO."
                              );
                            });
                          }}
                          className="arthnex-btn-primary inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50"
                        >
                          <Link2 className="h-3 w-3" />
                          Link {suggestion.po_number}
                        </button>
                      ) : (
                        <span className="text-[11px] text-[#64748B]">No matching PO</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
