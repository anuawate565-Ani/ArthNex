"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildReconciliationPackCsv,
  forecast,
  receiptMatch,
  RULE_VERSION,
  traceInvoice,
  type CashInput,
  type Receipt,
} from "@/lib/decisionSupport";
import { triggerTextDownload } from "@/lib/exports";
import { formatInr } from "@/lib/formatters";
import { isConfirmedDuplicate } from "@/lib/invoicePolicy";
import { getSupabaseClient } from "@/lib/supabaseClient";
import {
  buildAllocationRpcPayload,
  deriveAllocationStatus,
  normalizeMatchSku,
  normalizeMatchUnit,
  summarizeAllocationQuantities,
  type ThreeWayMatchAllocation,
} from "@/lib/threeWayMatchClient";
import type { Company, Invoice, PurchaseOrder } from "@/lib/types";

interface Props {
  company: Company;
  invoices: Invoice[];
  orders: PurchaseOrder[];
  cutoff: string;
  inspect: (id: string) => void;
  onRefreshWorkspace?: () => Promise<void>;
}

type EventRow = {
  id: string;
  entity: string;
  entity_id: string;
  action: string;
  recorded_at: string;
  actor_id: string | null;
  request_id?: string | null;
};

const field =
  "block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-xs text-white focus:border-violet-400 focus:outline-none";

const COMMITTED_BADGE: Record<string, string> = {
  Matched: "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/40",
  "Partially Matched": "bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/40",
  Mismatch: "bg-rose-500/20 text-rose-300 ring-1 ring-rose-400/40",
};

export function DecisionDesk({
  company,
  invoices,
  orders,
  cutoff,
  inspect,
  onRefreshWorkspace,
}: Props) {
  const [inputs, setInputs] = useState<CashInput[]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [allocations, setAllocations] = useState<ThreeWayMatchAllocation[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [revision, reload] = useState(0);
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState(30);
  const [delay, setDelay] = useState(0);
  const [selected, setSelected] = useState("");
  const [payDate, setPayDate] = useState(cutoff);
  const [query, setQuery] = useState("");
  const [auditQuery, setAuditQuery] = useState("");
  const [appliedAuditQuery, setAppliedAuditQuery] = useState("");
  const [auditCursors, setAuditCursors] = useState<
    Array<{ recorded_at: string; id: string }>
  >([]);
  const [auditOpen, setAuditOpen] = useState(false);

  // Durable 3-way match allocation form state (AUD-021-03)
  const [allocInvoiceId, setAllocInvoiceId] = useState("");
  const [allocInvoiceLineId, setAllocInvoiceLineId] = useState("");
  const [allocReceiptId, setAllocReceiptId] = useState("");
  const [allocQty, setAllocQty] = useState("");
  const pendingReqRef = useRef<{ sig: string; requestId: string } | null>(null);

  const auditPage = auditCursors.length;
  const activeCursor = auditCursors.at(-1) ?? null;

  useEffect(() => {
    setReady(false);
  }, [company.id]);

  useEffect(() => {
    let active = true;
    setMessage("");
    const db = getSupabaseClient();

    let auditReq = db
      .from("workspace_audit")
      .select("id,entity,entity_id,action,actor_id,recorded_at,request_id")
      .eq("company_id", company.id)
      .order("recorded_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(50);

    const trimmed = appliedAuditQuery.trim();
    if (trimmed) {
      // Strip PostgREST filter delimiters while preserving underscores so snake_case
      // table names (e.g. three_way_match_allocations, invoice_payments) match literally.
      const safeLike = trimmed.replace(/[%(),\\]/g, "").replace(/_/g, "\\_");
      const isUuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
      if (isUuid) {
        auditReq = auditReq.or(
          `entity_id.eq.${trimmed},actor_id.eq.${trimmed},request_id.ilike.%${safeLike}%`
        );
      } else if (safeLike) {
        auditReq = auditReq.or(
          `entity.ilike.%${safeLike}%,action.ilike.%${safeLike}%,request_id.ilike.%${safeLike}%`
        );
      }
    }

    if (activeCursor) {
      auditReq = auditReq.or(
        `recorded_at.lt.${activeCursor.recorded_at},and(recorded_at.eq.${activeCursor.recorded_at},id.lt.${activeCursor.id})`
      );
    }

    Promise.all([
      db.from("cash_inputs").select("*").eq("company_id", company.id),
      db.from("goods_receipts").select("*").eq("company_id", company.id),
      db
        .from("three_way_match_allocations")
        .select("*")
        .eq("company_id", company.id)
        .order("created_at", { ascending: false }),
      auditReq,
    ]).then(
      ([c, r, m, a]) => {
        if (!active) return;
        if (c.error || r.error || m.error || a.error) {
          setMessage(
            "Decision records could not be loaded. Check that migrations 019–022 are applied and retry."
          );
          return;
        }
        setInputs(c.data as CashInput[]);
        setReceipts(r.data as Receipt[]);
        setAllocations((m.data ?? []) as ThreeWayMatchAllocation[]);
        setEvents(a.data as EventRow[]);
        setReady(true);
      },
      () => {
        if (active) setMessage("Workspace connection unavailable.");
      }
    );
    return () => {
      active = false;
    };
  }, [company.id, revision, appliedAuditQuery, activeCursor]);

  const workspaceInvoices = useMemo(
    () => invoices.filter((i) => i.company_id === company.id),
    [invoices, company.id]
  );
  const portfolio = workspaceInvoices.filter((i) => i.delivery_date <= cutoff);
  const rows = portfolio.map((i) => {
    const committedForInv = allocations.filter((a) => a.invoice_id === i.id);
    return {
      invoice: i,
      trace: traceInvoice(i, cutoff),
      committed: committedForInv,
      match: receiptMatch(
        i,
        orders.find((p) => p.id === i.po_id),
        receipts,
        portfolio,
        cutoff
      ),
    };
  });

  const baseline = forecast(company.id, cutoff, days, inputs, workspaceInvoices, delay);
  const scenario = forecast(
    company.id,
    cutoff,
    days,
    inputs,
    workspaceInvoices,
    delay,
    selected ? { id: selected, date: payDate } : undefined
  );

  // Allocation candidate resolution (strictly scoped by company, vendor, and PO link)
  const allocatableInvoices = useMemo(
    () =>
      workspaceInvoices.filter(
        (i) => !isConfirmedDuplicate(i) && (i.line_items?.length ?? 0) > 0
      ),
    [workspaceInvoices]
  );

  const selectedInvoice = allocatableInvoices.find((i) => i.id === allocInvoiceId);
  const selectedInvLine = selectedInvoice?.line_items?.find(
    (l) => l.id === allocInvoiceLineId
  );

  const compatibleReceipts = useMemo(() => {
    if (!selectedInvoice || !selectedInvLine) return [];
    const invSku = normalizeMatchSku(selectedInvLine.sku);
    const invUnit = normalizeMatchUnit(selectedInvLine.unit);
    if (!invSku) return [];
    return receipts
      .map((r) => {
        const po = orders.find((o) => o.id === r.po_id);
        const poLine = po?.line_items?.find((l) => l.id === r.line_id);
        return { receipt: r, po, poLine };
      })
      .filter(({ po, poLine }) => {
        if (!po || !poLine) return false;
        if (po.company_id !== company.id || po.status === "Cancelled") return false;
        if (po.vendor_id !== selectedInvoice.vendor_id) return false;
        if (selectedInvoice.po_id && selectedInvoice.po_id !== po.id) return false;
        const poSku = normalizeMatchSku(poLine.sku);
        const poUnit = normalizeMatchUnit(poLine.unit);
        if (!poSku || poSku !== invSku) return false;
        if (poUnit && poUnit !== invUnit) return false;
        return true;
      });
  }, [selectedInvoice, selectedInvLine, receipts, orders, company.id]);

  const activeReceiptMatch = compatibleReceipts.find(
    (x) => x.receipt.id === allocReceiptId
  );

  const qtySummary =
    selectedInvLine && activeReceiptMatch
      ? summarizeAllocationQuantities({
          receipt: activeReceiptMatch.receipt,
          invoiceLine: selectedInvLine,
          allocations,
        })
      : null;

  async function save(form: HTMLFormElement, table: "cash_inputs" | "goods_receipts") {
    setBusy(true);
    setMessage("");
    setSuccessMsg("");
    try {
      const raw = Object.fromEntries(new FormData(form));
      if (table === "cash_inputs") {
        const amount = Number(raw.amount);
        const collected = Number(raw.collected);
        const kind = raw.kind === "receipt" ? "receipt" : "opening";
        if (!Number.isFinite(amount) || amount < 0) {
          setMessage("Amount must be a non-negative number.");
          return;
        }
        if (!Number.isFinite(collected) || collected < 0 || collected > amount) {
          setMessage("Collected amount must be between 0 and the total amount.");
          return;
        }
        if (kind === "opening" && collected !== 0) {
          setMessage("Opening cash cannot have a non-zero collected amount.");
          return;
        }
        const result = await getSupabaseClient()
          .from("cash_inputs")
          .insert({
            company_id: company.id,
            kind,
            effective_date: String(raw.effective_date),
            amount,
            collected,
            source: String(raw.source).trim(),
          });
        if (result.error) throw result.error;
        setSuccessMsg("Cash input recorded.");
      } else {
        const lineId = String(raw.line_id);
        const po = orders.find((o) => o.line_items?.some((l) => l.id === lineId));
        if (!po) {
          setMessage("Select a valid Purchase Order line.");
          return;
        }
        const received = Number(raw.received);
        const accepted = Number(raw.accepted);
        const rejected = Number(raw.rejected);
        if (
          !Number.isFinite(received) ||
          received <= 0 ||
          !Number.isFinite(accepted) ||
          accepted < 0 ||
          !Number.isFinite(rejected) ||
          rejected < 0 ||
          accepted + rejected > received
        ) {
          setMessage(
            "Quantities invalid: received must be > 0 and accepted + rejected must not exceed received."
          );
          return;
        }
        const result = await getSupabaseClient()
          .from("goods_receipts")
          .insert({
            company_id: company.id,
            po_id: po.id,
            line_id: lineId,
            grn_number: String(raw.grn_number).trim(),
            received_on: String(raw.received_on),
            received,
            accepted,
            rejected,
          });
        if (result.error) throw result.error;
        setSuccessMsg("Goods receipt recorded.");
      }
      form.reset();
      reload((r) => r + 1);
    } catch (err) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : "Entry could not be recorded. Check the values and refresh before retrying.";
      setMessage(msg);
    } finally {
      setBusy(false);
    }
  }

  async function commitAllocation(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setMessage("");
    setSuccessMsg("");

    if (!selectedInvoice || !selectedInvLine || !activeReceiptMatch) {
      setMessage("Select an invoice line and a compatible accepted goods receipt.");
      return;
    }
    const { receipt, po, poLine } = activeReceiptMatch;
    if (!po || !poLine) {
      setMessage("Selected goods receipt is missing its Purchase Order line.");
      return;
    }

    const qty = Number(allocQty);
    if (!Number.isFinite(qty) || qty <= 0) {
      setMessage("Allocated quantity must be greater than 0.");
      return;
    }

    const summary = summarizeAllocationQuantities({
      receipt,
      invoiceLine: selectedInvLine,
      allocations,
    });

    if (qty > summary.maxAllocatable) {
      setMessage(
        `Allocated quantity (${qty}) exceeds available remaining limit (${summary.maxAllocatable}).`
      );
      return;
    }

    const existingVersions = allocations
      .filter((a) => a.invoice_line_id === selectedInvLine.id)
      .map((a) => a.match_version);
    const nextVersion = existingVersions.length ? Math.max(...existingVersions) + 1 : 1;

    const matchStatus = deriveAllocationStatus({
      invoiceLine: selectedInvLine,
      poLine,
      previouslyAllocatedOnLine: summary.invoiceLineAllocated,
      allocatedQty: qty,
    });

    const sig = [
      company.id,
      selectedInvoice.id,
      selectedInvLine.id,
      po.id,
      receipt.id,
      qty,
      matchStatus,
      nextVersion,
    ].join("|");

    if (!pendingReqRef.current || pendingReqRef.current.sig !== sig) {
      pendingReqRef.current = { sig, requestId: crypto.randomUUID() };
    }

    const payload = buildAllocationRpcPayload({
      companyId: company.id,
      invoiceId: selectedInvoice.id,
      poId: po.id,
      receiptId: receipt.id,
      invoiceLine: selectedInvLine,
      poLine,
      allocatedQty: qty,
      matchStatus,
      matchVersion: nextVersion,
      requestId: pendingReqRef.current.requestId,
    });

    setBusy(true);
    try {
      const { data: allocId, error } = await getSupabaseClient().rpc(
        "allocate_three_way_match",
        payload
      );
      if (error) {
        setMessage(error.message || "Three-way match allocation rejected by database.");
        return;
      }
      pendingReqRef.current = null;
      setSuccessMsg(
        `Committed ${matchStatus} allocation (${qty} ${payload.p_unit}, v${nextVersion}) — ID ${String(allocId).slice(0, 8)}…`
      );
      setAllocQty("");
      reload((r) => r + 1);
      if (onRefreshWorkspace) {
        await onRefreshWorkspace();
      }
    } catch (err) {
      setMessage(
        err instanceof Error
          ? err.message
          : "Allocation failed. Retry safely using the same request."
      );
    } finally {
      setBusy(false);
    }
  }

  async function downloadPack(format: "json" | "csv") {
    setBusy(true);
    setMessage("");
    setSuccessMsg("");
    try {
      const id = crypto.randomUUID();
      const { error } = await getSupabaseClient().rpc("record_report_generation", {
        p_company: company.id,
        p_cutoff: cutoff,
        p_request: id,
      });
      if (error) throw error;

      if (format === "csv") {
        const csv = buildReconciliationPackCsv({
          companyName: company.name,
          cutoff,
          rows,
        });
        triggerTextDownload(
          `ArthNex-reconciliation-${cutoff}.csv`,
          csv,
          "text/csv;charset=utf-8"
        );
      } else {
        const snapshot = {
          id,
          company: company.id,
          companyName: company.name,
          cutoff,
          generated: new Date().toISOString(),
          currency: "INR",
          timezone: "Asia/Kolkata",
          version: RULE_VERSION,
          rows: rows.map(({ trace, match, committed }) => ({
            trace,
            preliminaryMatch: match,
            committedAllocations: committed,
          })),
          receipts,
          forecast: baseline,
          scenario,
          assumptions: { delay, selected, payDate },
          totalActive:
            rows.reduce(
              (v, r) =>
                v + (r.trace.excluded ? 0 : Math.round(r.trace.outstanding * 100)),
              0
            ) / 100,
        };
        triggerTextDownload(
          `ArthNex-reconciliation-${cutoff}.json`,
          JSON.stringify(snapshot, null, 2),
          "application/json"
        );
      }
      reload((r) => r + 1);
    } catch {
      setMessage("Generation could not be recorded. Refresh and retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="saas-card space-y-4 p-4 text-xs text-slate-200"
      aria-label="Payment Decision Desk"
    >
      <div>
        <h2 className="text-xl font-semibold text-white">Payment Decision Desk</h2>
        <p className="text-slate-400">
          INR · {cutoff} · Asia/Kolkata · {RULE_VERSION}
        </p>
      </div>
      {message && (
        <p
          role="alert"
          className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-200"
        >
          {message}
        </p>
      )}
      {successMsg && (
        <p
          role="status"
          className="rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-emerald-200"
        >
          {successMsg}
        </p>
      )}
      {!ready ? (
        <button
          type="button"
          className="rounded border border-white/15 bg-white/5 px-3 py-1.5 text-white hover:bg-white/10"
          onClick={() => reload((r) => r + 1)}
        >
          {message ? "Retry" : "Loading decision records…"}
        </button>
      ) : (
        <>
          <details className="rounded border border-white/10 bg-white/[0.02] p-3">
            <summary className="cursor-pointer font-semibold text-white">
              Record cash, expected collections or accepted goods
            </summary>
            <form
              className="my-3 grid gap-2 sm:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault();
                void save(e.currentTarget, "cash_inputs");
              }}
            >
              <label>
                Cash input
                <select name="kind" className={field}>
                  <option value="opening">Opening cash</option>
                  <option value="receipt">Expected receipt</option>
                </select>
              </label>
              <label>
                Effective date
                <input
                  type="date"
                  name="effective_date"
                  defaultValue={cutoff}
                  required
                  className={field}
                />
              </label>
              <label>
                Amount (₹)
                <input
                  name="amount"
                  type="number"
                  min="0"
                  step=".01"
                  required
                  className={field}
                />
              </label>
              <label>
                Already collected (₹)
                <input
                  name="collected"
                  type="number"
                  defaultValue="0"
                  min="0"
                  step=".01"
                  required
                  className={field}
                />
              </label>
              <label>
                Source
                <input name="source" required maxLength={200} className={field} />
              </label>
              <button
                type="submit"
                disabled={busy}
                className="self-end rounded bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                Record cash input
              </button>
            </form>
            <form
              className="grid gap-2 sm:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault();
                void save(e.currentTarget, "goods_receipts");
              }}
            >
              <label>
                PO line
                <select required name="line_id" className={field}>
                  <option value="">Select line</option>
                  {orders
                    .filter((p) => p.status !== "Cancelled")
                    .flatMap((p) =>
                      (p.line_items ?? []).map((l) => (
                        <option key={l.id} value={l.id}>
                          {p.po_number} · {l.description} ({l.unit})
                        </option>
                      ))
                    )}
                </select>
              </label>
              <label>
                GRN number
                <input required name="grn_number" maxLength={100} className={field} />
              </label>
              <label>
                Receipt date
                <input type="date" required name="received_on" className={field} />
              </label>
              {(["received", "accepted", "rejected"] as const).map((k) => (
                <label key={k}>
                  {k} quantity
                  <input
                    required
                    name={k}
                    min="0"
                    step=".0001"
                    type="number"
                    className={field}
                  />
                </label>
              ))}
              <button
                type="submit"
                disabled={busy}
                className="rounded bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                Record goods receipt
              </button>
            </form>
          </details>

          {/* Durable Versioned 3-Way Match Allocation Panel (AUD-021-03) */}
          <details
            open={allocations.length > 0 || compatibleReceipts.length > 0}
            className="rounded border border-violet-500/30 bg-violet-950/15 p-3"
          >
            <summary className="cursor-pointer font-semibold text-white">
              Commit durable 3-way match allocation ({allocations.length} committed in DB)
            </summary>
            <p className="mt-1 text-[11px] text-slate-400">
              Authoritative server-verified allocations validated against persisted
              invoice lines, PO lines, and accepted goods receipts (migration 022).
              Preliminary client checks below are advisory until committed here.
            </p>
            <form
              className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4"
              onSubmit={(e) => void commitAllocation(e)}
            >
              <label>
                Invoice
                <select
                  className={field}
                  data-testid="alloc-invoice-select"
                  value={allocInvoiceId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setAllocInvoiceId(nextId);
                    const inv = allocatableInvoices.find((i) => i.id === nextId);
                    setAllocInvoiceLineId(inv?.line_items?.[0]?.id ?? "");
                    setAllocReceiptId("");
                    setAllocQty("");
                  }}
                >
                  <option value="">Select invoice with lines</option>
                  {allocatableInvoices.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.invoice_number} · {i.vendor?.name ?? "Vendor"}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                Invoice Line (authoritative)
                <select
                  className={field}
                  data-testid="alloc-invoice-line-select"
                  value={allocInvoiceLineId}
                  disabled={!selectedInvoice}
                  onChange={(e) => {
                    setAllocInvoiceLineId(e.target.value);
                    setAllocReceiptId("");
                    setAllocQty("");
                  }}
                >
                  <option value="">Select line item</option>
                  {(selectedInvoice?.line_items ?? []).map((l) => (
                    <option key={l.id} value={l.id}>
                      L{l.line_number}: {l.sku || "(blank SKU)"} · {l.quantity}{" "}
                      {l.unit ?? "NOS"} @ ₹{l.unit_price} ({l.tax_rate}% GST)
                    </option>
                  ))}
                </select>
              </label>

              <label>
                Compatible Accepted GRN
                <select
                  className={field}
                  data-testid="alloc-receipt-select"
                  value={allocReceiptId}
                  disabled={!selectedInvLine}
                  onChange={(e) => {
                    const nextRid = e.target.value;
                    setAllocReceiptId(nextRid);
                    const found = compatibleReceipts.find(
                      (x) => x.receipt.id === nextRid
                    );
                    if (found && selectedInvLine) {
                      const s = summarizeAllocationQuantities({
                        receipt: found.receipt,
                        invoiceLine: selectedInvLine,
                        allocations,
                      });
                      setAllocQty(s.maxAllocatable > 0 ? String(s.maxAllocatable) : "");
                    }
                  }}
                >
                  <option value="">
                    {compatibleReceipts.length
                      ? "Select GRN"
                      : "No matching SKU/vendor GRN"}
                  </option>
                  {compatibleReceipts.map(({ receipt: r, po }) => {
                    const allocated = allocations
                      .filter((a) => a.receipt_id === r.id)
                      .reduce((sum, a) => sum + Number(a.allocated_qty), 0);
                    const rem = Math.max(0, Number(r.accepted) - allocated);
                    return (
                      <option key={r.id} value={r.id}>
                        {po?.po_number} · {r.grn_number} (rem {rem}/{r.accepted})
                      </option>
                    );
                  })}
                </select>
              </label>

              <label>
                Quantity to allocate
                <input
                  type="number"
                  step="0.0001"
                  min="0.0001"
                  data-testid="alloc-qty-input"
                  className={field}
                  value={allocQty}
                  onChange={(e) => setAllocQty(e.target.value)}
                  placeholder="e.g. 25"
                />
              </label>

              {qtySummary && activeReceiptMatch?.poLine && selectedInvLine && (
                <div className="sm:col-span-2 lg:col-span-3 rounded border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] text-slate-300">
                  GRN accepted <strong>{qtySummary.receiptAccepted}</strong> · allocated{" "}
                  <strong>{qtySummary.receiptAllocated}</strong> · remaining{" "}
                  <strong>{qtySummary.receiptRemaining}</strong> | Invoice line qty{" "}
                  <strong>{qtySummary.invoiceLineQty}</strong> · allocated{" "}
                  <strong>{qtySummary.invoiceLineAllocated}</strong> · remaining{" "}
                  <strong>{qtySummary.invoiceLineRemaining}</strong> | Classification:{" "}
                  <strong className="text-white">
                    {deriveAllocationStatus({
                      invoiceLine: selectedInvLine,
                      poLine: activeReceiptMatch.poLine,
                      previouslyAllocatedOnLine: qtySummary.invoiceLineAllocated,
                      allocatedQty: Number(allocQty) || 0,
                    })}
                  </strong>
                </div>
              )}

              <button
                type="submit"
                data-testid="alloc-submit-btn"
                disabled={busy || !activeReceiptMatch || !selectedInvLine}
                className="self-end rounded bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                {busy ? "Committing…" : "Commit 3-Way Allocation"}
              </button>
            </form>

            {allocations.length > 0 && (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-white/10 text-slate-400">
                    <tr>
                      <th className="py-1.5 pr-3">Invoice</th>
                      <th className="py-1.5 pr-3">SKU</th>
                      <th className="py-1.5 pr-3">Qty</th>
                      <th className="py-1.5 pr-3">Price / Tax</th>
                      <th className="py-1.5 pr-3">Status (DB)</th>
                      <th className="py-1.5 pr-3">Version</th>
                      <th className="py-1.5">Recorded</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {allocations.map((a) => {
                      const inv = workspaceInvoices.find((i) => i.id === a.invoice_id);
                      return (
                        <tr key={a.id} data-testid={`committed-alloc-${a.id}`}>
                          <td className="py-1.5 pr-3 font-mono text-white">
                            {inv?.invoice_number ?? a.invoice_id.slice(0, 8)}
                          </td>
                          <td className="py-1.5 pr-3 font-mono">
                            {a.line_sku ?? "—"} ({a.unit ?? ""})
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">
                            {Number(a.allocated_qty)}
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">
                            ₹{Number(a.unit_price)} · {Number(a.tax_rate)}%
                          </td>
                          <td className="py-1.5 pr-3">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                COMMITTED_BADGE[a.match_status] ??
                                "bg-white/10 text-white"
                              }`}
                            >
                              {a.match_status}
                            </span>
                          </td>
                          <td className="py-1.5 pr-3 font-mono text-slate-300">
                            v{a.match_version} · {a.rule_version}
                          </td>
                          <td className="py-1.5 font-mono text-slate-400">
                            {a.created_at.slice(0, 19).replace("T", " ")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </details>

          <h3 className="font-semibold text-white">Cash forecast</h3>
          <div className="grid gap-2 sm:grid-cols-4">
            <label>
              Horizon
              <select
                value={days}
                onChange={(e) => setDays(+e.target.value)}
                className={field}
              >
                {[30, 60, 90].map((n) => (
                  <option key={n} value={n}>
                    {n} days
                  </option>
                ))}
              </select>
            </label>
            <label>
              Collection delay (days)
              <input
                value={delay}
                type="number"
                min="0"
                max="365"
                onChange={(e) => setDelay(Math.min(365, Math.max(0, +e.target.value)))}
                className={field}
              />
            </label>
            <label>
              Reschedule payable
              <select
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
                className={field}
              >
                <option value="">Due-date baseline</option>
                {rows
                  .filter(
                    (r) =>
                      !r.trace.excluded && !r.trace.disputed && r.trace.outstanding > 0
                  )
                  .map((r) => (
                    <option key={r.trace.id} value={r.trace.id}>
                      {r.trace.number}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Scenario date
              <input
                type="date"
                value={payDate}
                min={cutoff}
                onChange={(e) => setPayDate(e.target.value || cutoff)}
                className={field}
              />
            </label>
          </div>
          <p className="text-slate-100">
            {scenario.closing === null
              ? "Closing cash unavailable. Check opening cash, deadlines, ledger history and currency."
              : `Baseline closing ${formatInr(baseline.closing ?? 0)} · Scenario closing ${formatInr(scenario.closing)} · First shortfall ${scenario.firstShortfall ?? "none"}`}
          </p>

          <details className="rounded border border-white/10 bg-white/[0.02] p-2.5">
            <summary className="cursor-pointer font-medium text-white">
              Trace forecast inputs ({scenario.included.length} included,{" "}
              {scenario.excluded.length} excluded)
            </summary>
            <p className="mt-1">
              Opening cash{" "}
              {baseline.opening
                ? `${formatInr(baseline.opening.amount)} · ${baseline.opening.source}`
                : "unavailable"}
              . Only entered receipts are included.
            </p>
            {scenario.included.map((e) => (
              <p key={e.id}>
                {e.date} · {e.kind} · {formatInr(e.paise / 100)} · {e.id}
              </p>
            ))}
            {scenario.excluded.length > 0 && (
              <div className="mt-2 border-t border-white/10 pt-2 text-slate-400">
                <p className="font-semibold text-slate-300">Excluded records:</p>
                {scenario.excluded.map((ex) => (
                  <p key={`${ex.id}-${ex.reason}`}>
                    {ex.id} · {ex.reason}
                  </p>
                ))}
              </div>
            )}
          </details>

          <label>
            Filter invoices and exceptions
            <input
              className={field}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {rows
            .filter((r) =>
              [r.trace.number, ...r.trace.exceptions.map((e) => e.title)]
                .join(" ")
                .toLowerCase()
                .includes(query.toLowerCase())
            )
            .map(({ trace: t, match, committed }) => (
              <details
                key={t.id}
                className="rounded border border-white/10 bg-white/[0.02] p-2.5"
              >
                <summary className="cursor-pointer font-medium text-white">
                  {t.number} · {formatInr(t.outstanding)} ·{" "}
                  {t.excluded
                    ? "Excluded duplicate"
                    : t.disputed
                      ? "Dispute under review"
                      : committed.length > 0
                        ? `Committed: ${committed[0].match_status} (v${committed[0].match_version})`
                        : `Preliminary: ${match.status}`}
                </summary>
                <p className="mt-1">
                  Trace this number · {formatInr(t.billed)} billed − {formatInr(t.paid)}{" "}
                  confirmed = {formatInr(t.outstanding)}.{" "}
                  {t.incomplete && "Legacy payment dates incomplete."}
                </p>
                {t.payments.map((p) => (
                  <p key={p.id}>
                    {p.date} · {formatInr(p.amount)} ·{" "}
                    {p.counted ? "Included" : "Excluded"}
                  </p>
                ))}
                {match.lines.map((l, i) => (
                  <p key={i}>
                    {l.description} · Preliminary check: {l.status} · quantity gap{" "}
                    {l.gap ?? "unknown"}
                    {l.awaitingInspection
                      ? ` · awaiting inspection ${l.awaitingInspection}`
                      : ""}
                  </p>
                ))}
                {committed.map((c) => (
                  <p key={c.id} className="text-emerald-300">
                    Committed DB Match: {c.line_sku} {Number(c.allocated_qty)} {c.unit} ·{" "}
                    {c.match_status} (v{c.match_version} / {c.rule_version})
                  </p>
                ))}
                {t.exceptions.map((e) => (
                  <p key={e.id}>
                    {e.title} · {e.status}
                  </p>
                ))}
                <button
                  type="button"
                  onClick={() => inspect(t.id)}
                  className="mt-1.5 rounded border border-white/15 bg-white/5 px-2.5 py-1 text-violet-300 hover:bg-white/10"
                >
                  Inspect invoice evidence and exceptions
                </button>
              </details>
            ))}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void downloadPack("json")}
              className="rounded bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
            >
              Generate reconciliation pack (JSON)
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void downloadPack("csv")}
              className="rounded border border-white/15 bg-white/5 px-3 py-1.5 font-semibold text-white hover:bg-white/10 disabled:opacity-50"
            >
              Generate reconciliation pack (CSV)
            </button>
          </div>

          <details
            open={auditOpen}
            onToggle={(e) => setAuditOpen((e.currentTarget as HTMLDetailsElement).open)}
            className="rounded border border-white/10 bg-white/[0.02] p-2.5"
          >
            <summary className="cursor-pointer font-medium text-white">
              Audit history · page {auditPage + 1}
            </summary>
            <form
              className="mt-2 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                setAuditCursors([]);
                setAppliedAuditQuery(auditQuery);
              }}
            >
              <input
                className={field}
                aria-label="Search full audit timeline"
                value={auditQuery}
                onChange={(e) => setAuditQuery(e.target.value)}
                placeholder="Search entity, action, UUID, or request ID across full history…"
              />
              <button
                type="submit"
                className="rounded border border-white/15 bg-white/10 px-3 py-1 text-white hover:bg-white/20"
              >
                Search
              </button>
              {appliedAuditQuery && (
                <button
                  type="button"
                  className="rounded border border-white/15 px-2.5 py-1 text-slate-300 hover:bg-white/10"
                  onClick={() => {
                    setAuditQuery("");
                    setAppliedAuditQuery("");
                    setAuditCursors([]);
                  }}
                >
                  Clear
                </button>
              )}
            </form>
            <div className="mt-2 space-y-1">
              {events.map((e) => (
                <p key={e.id} className="font-mono text-[11px] text-slate-300">
                  {e.recorded_at} · {e.entity} · {e.action} · {e.entity_id} ·{" "}
                  {e.actor_id ?? "system"}
                  {e.request_id ? ` · req:${e.request_id}` : ""}
                </p>
              ))}
            </div>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={!auditPage}
                onClick={() => setAuditCursors((prev) => prev.slice(0, -1))}
                className="rounded border border-white/15 px-2.5 py-1 disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={events.length < 50}
                onClick={() => {
                  const last = events.at(-1);
                  if (!last) return;
                  setAuditCursors((prev) => [
                    ...prev,
                    { recorded_at: last.recorded_at, id: last.id },
                  ]);
                }}
                className="rounded border border-white/15 px-2.5 py-1 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
