import { addDaysIso } from "./arbitrage.ts";
import { escapeCsvCell } from "./exports.ts";
import { isConfirmedDuplicate } from "./invoicePolicy.ts";
import { computeInvoiceBalance, paymentActiveOn } from "./paymentLedger.ts";
import type { Invoice, PurchaseOrder } from "./types.ts";

export interface CashInput {
  id: string;
  company_id: string;
  kind: "opening" | "receipt";
  effective_date: string;
  amount: number;
  collected: number;
  source: string;
}

export interface Receipt {
  id: string;
  company_id: string;
  po_id: string;
  line_id: string;
  grn_number: string;
  received_on: string;
  received: number;
  accepted: number;
  rejected: number;
}

export const RULE_VERSION = "decision-v1";
const paise = (amount: number) => Math.round(Number(amount) * 100);
const qty4 = (value: number) => Math.round(Number(value) * 10000) / 10000;

export function traceInvoice(invoice: Invoice, cutoff: string) {
  const balance = computeInvoiceBalance(invoice, invoice.payments, cutoff);
  return {
    id: invoice.id,
    number: invoice.invoice_number,
    cutoff,
    currency: invoice.currency ?? "INR",
    version: RULE_VERSION,
    formula: "billed - confirmed_payments_active_on_cutoff = outstanding",
    billed: balance.totalAmount,
    paid: balance.confirmedPaid,
    outstanding: balance.outstandingAmount,
    incomplete: balance.historyIncomplete,
    excluded: isConfirmedDuplicate(invoice),
    disputed: invoice.status === "Disputed",
    deliveryDate: invoice.delivery_date,
    acceptanceDate: invoice.acceptance_date,
    objectionDate: invoice.written_objection_date,
    hasWrittenAgreement: invoice.has_written_agreement,
    agreedCreditDays: invoice.agreed_credit_days,
    creditTermBasis: invoice.credit_term_basis ?? null,
    ruleAppliedNote: invoice.rule_applied_note ?? null,
    deadline: invoice.final_statutory_payment_deadline,
    payments: (invoice.payments ?? [])
      .filter((p) => p.payment_date <= cutoff)
      .map((p) => ({
        id: p.id,
        date: p.payment_date,
        amount: Number(p.amount),
        status: p.status,
        reversedOn: p.reversed_on ?? null,
        counted: paymentActiveOn(p, cutoff),
      })),
    exceptions: (invoice.discrepancies ?? []).map((d) => ({
      id: d.id,
      title: d.title,
      status: d.status,
    })),
    evidence: (invoice.evidence ?? []).map((e) => ({
      id: e.id,
      hash: e.sha256_hash,
    })),
  };
}

export function receiptMatch(
  invoice: Invoice,
  po: PurchaseOrder | undefined,
  receipts: Receipt[],
  invoices: Invoice[],
  cutoff: string
) {
  if (
    !po ||
    po.company_id !== invoice.company_id ||
    po.vendor_id !== invoice.vendor_id ||
    po.status === "Cancelled" ||
    isConfirmedDuplicate(invoice)
  ) {
    return { status: "Not Matchable" as const, lines: [] };
  }

  const lines = (invoice.line_items ?? []).map((line) => {
    const candidates = (po.line_items ?? []).filter(
      (l) => l.sku && l.sku === line.sku && l.unit === line.unit
    );
    if (candidates.length !== 1) {
      return {
        description: line.description,
        status: "Pending Evidence" as const,
        gap: null,
        accepted: null,
        rejected: null,
        awaitingInspection: null,
        totalBilled: null,
        variance: null,
        receiptIds: [] as string[],
      };
    }

    const ordered = candidates[0];
    const receivedRows = receipts.filter(
      (r) =>
        r.company_id === invoice.company_id &&
        r.po_id === po.id &&
        r.line_id === ordered.id &&
        r.received_on <= cutoff
    );

    const receivedQty = qty4(receivedRows.reduce((n, r) => n + Number(r.received), 0));
    const accepted = qty4(receivedRows.reduce((n, r) => n + Number(r.accepted), 0));
    const rejected = qty4(receivedRows.reduce((n, r) => n + Number(r.rejected), 0));
    const awaitingInspection = Math.max(0, qty4(receivedQty - accepted - rejected));

    const totalBilled = qty4(
      invoices
        .filter(
          (i) =>
            i.company_id === invoice.company_id &&
            i.vendor_id === po.vendor_id &&
            i.po_id === po.id &&
            i.delivery_date <= cutoff &&
            !isConfirmedDuplicate(i)
        )
        .flatMap((i) => i.line_items ?? [])
        .filter((l) => l.sku === line.sku && l.unit === line.unit)
        .reduce((n, l) => n + Number(l.quantity), 0)
    );

    const gap = Math.max(0, qty4(totalBilled - accepted));
    const lineTax = Number(line.tax_rate ?? 0);
    const orderedTax = Number(ordered.tax_rate ?? 0);
    const hasMismatch =
      Number(line.unit_price) !== Number(ordered.unit_price) ||
      lineTax !== orderedTax ||
      (invoice.currency ?? "INR") !== po.currency ||
      totalBilled > Number(ordered.quantity);

    const status = hasMismatch
      ? ("Mismatch" as const)
      : receivedRows.length === 0
        ? ("Pending Evidence" as const)
        : gap > 0
          ? ("Partially Matched" as const)
          : ("Fully Matched" as const);

    return {
      description: line.description,
      status,
      gap,
      accepted,
      rejected,
      awaitingInspection,
      totalBilled,
      variance: paise(gap * Number(ordered.unit_price)) / 100,
      receiptIds: receivedRows.map((r) => r.id),
    };
  });

  const status =
    (["Mismatch", "Pending Evidence", "Partially Matched"] as const).find((s) =>
      lines.some((l) => l.status === s)
    ) ?? (lines.length ? ("Fully Matched" as const) : ("Pending Evidence" as const));

  return { status, lines };
}

export function forecast(
  company: string,
  cutoff: string,
  days: number,
  inputs: CashInput[],
  invoices: Invoice[],
  delay = 0,
  replace?: { id: string; date: string }
) {
  const safeDelay = Math.max(0, Math.floor(Number(delay) || 0));
  const own = inputs.filter((i) => i.company_id === company);
  const opening = own.find((i) => i.kind === "opening" && i.effective_date === cutoff);
  const end = addDaysIso(cutoff, Math.max(0, Math.floor(Number(days) || 0)));
  const events: { date: string; id: string; paise: number; kind: string }[] = [];
  const missing: string[] = [];
  const excluded: { id: string; reason: string }[] = [];

  for (const inv of invoices) {
    if (inv.company_id !== company) continue;
    if (isConfirmedDuplicate(inv)) {
      excluded.push({ id: inv.id, reason: "confirmed_duplicate" });
      continue;
    }
    const balance = computeInvoiceBalance(inv, inv.payments, cutoff);
    if (!balance.outstandingAmount) {
      excluded.push({ id: inv.id, reason: "settled_on_cutoff" });
      continue;
    }
    const due =
      inv.id === replace?.id ? replace.date : inv.final_statutory_payment_deadline;
    if (!due || balance.historyIncomplete || (inv.currency ?? "INR") !== "INR") {
      missing.push(inv.id);
      continue;
    }
    // FIN-002: Separate historical transaction cutoff from forward forecast horizon.
    // An invoice delivered after `cutoff` whose due date falls within [cutoff, end]
    // is an upcoming obligation and MUST be included in the forward projection.
    const eventDate = due < cutoff ? cutoff : due;
    if (eventDate > end) {
      excluded.push({ id: inv.id, reason: "after_horizon" });
      continue;
    }
    events.push({
      date: eventDate,
      id: inv.id,
      paise: -paise(balance.outstandingAmount),
      kind: inv.delivery_date > cutoff ? "expected obligation" : "payable",
    });
  }

  for (const r of own) {
    if (r.kind !== "receipt") continue;
    const remainingPaise = paise(Number(r.amount)) - paise(Number(r.collected));
    if (remainingPaise <= 0) {
      excluded.push({ id: r.id, reason: "fully_collected" });
      continue;
    }
    const shifted = addDaysIso(r.effective_date, safeDelay);
    const eventDate = shifted < cutoff ? cutoff : shifted;
    if (eventDate > end) {
      excluded.push({ id: r.id, reason: "after_horizon" });
      continue;
    }
    events.push({
      date: eventDate,
      id: r.id,
      paise: remainingPaise,
      kind: "expected receipt",
    });
  }

  const included = [...events].sort(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
  );
  const daily = new Map<string, number>();
  for (const e of included) {
    daily.set(e.date, (daily.get(e.date) ?? 0) + e.paise);
  }

  let cash = opening ? paise(Number(opening.amount)) : 0;
  let lowest = cash;
  let first: string | null = null;
  for (const [date, net] of daily) {
    cash += net;
    lowest = Math.min(lowest, cash);
    if (cash < 0 && !first) first = date;
  }

  const complete = Boolean(opening) && missing.length === 0;
  return {
    cutoff,
    end,
    opening: opening ?? null,
    included,
    excluded,
    missing,
    closing: complete ? cash / 100 : null,
    firstShortfall: complete ? first : null,
    largestShortfall: complete ? Math.max(0, -lowest) / 100 : null,
  };
}

export function buildReconciliationPackCsv(params: {
  companyName: string;
  cutoff: string;
  rows: Array<{
    trace: ReturnType<typeof traceInvoice>;
    match: ReturnType<typeof receiptMatch>;
  }>;
}): string {
  const header = [
    "Invoice UUID",
    "Invoice #",
    "Cutoff",
    "Currency",
    "Billed (INR)",
    "Confirmed Paid (INR)",
    "Outstanding (INR)",
    "Duplicate Excluded",
    "Disputed",
    "Match Status",
    "Rule Version",
    "History Incomplete",
  ];
  const lines = [
    `# RECONCILIATION PACK — ${escapeCsvCell(params.companyName)} | Cutoff: ${params.cutoff} | Rule: ${RULE_VERSION}`,
    header.map(escapeCsvCell).join(","),
    ...params.rows.map(({ trace, match }) =>
      [
        trace.id,
        trace.number,
        trace.cutoff,
        trace.currency,
        trace.billed,
        trace.paid,
        trace.outstanding,
        trace.excluded ? "Yes" : "No",
        trace.disputed ? "Yes" : "No",
        match.status,
        trace.version,
        trace.incomplete ? "Yes" : "No",
      ]
        .map(escapeCsvCell)
        .join(",")
    ),
  ];
  return `\uFEFF${lines.join("\r\n")}`;
}
