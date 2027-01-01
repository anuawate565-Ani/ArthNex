import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildReconciliationPackCsv,
  forecast,
  receiptMatch,
  traceInvoice,
  type CashInput,
  type Receipt,
} from "../decisionSupport.ts";
import { locateFields, readFieldEvidence } from "../fieldEvidence.ts";
import type { ExtractedInvoiceData, Invoice, PurchaseOrder } from "../types.ts";

const cutoff = "2026-01-01";
const company = "workspace-A";
const invoice = {
  id: "invoice-1",
  company_id: company,
  vendor_id: "v",
  po_id: "po",
  invoice_number: "I1",
  delivery_date: cutoff,
  status: "Pending",
  currency: "INR",
  amount: 10000,
  final_statutory_payment_deadline: "2026-01-11",
  payments: [],
  line_items: [
    {
      sku: "part",
      unit: "NOS",
      description: "Part",
      quantity: 100,
      unit_price: 100,
      tax_rate: 0,
      line_total: 10000,
    },
  ],
} as unknown as Invoice;

const po = {
  id: "po",
  company_id: company,
  vendor_id: "v",
  currency: "INR",
  status: "Open",
  line_items: [{ ...invoice.line_items![0], id: "line" }],
} as unknown as PurchaseOrder;

const receipt: Receipt = {
  company_id: company,
  po_id: "po",
  line_id: "line",
  grn_number: "GR-1",
  received_on: cutoff,
  id: "r",
  received: 100,
  accepted: 80,
  rejected: 0,
};

const opening: CashInput = {
  id: "o",
  kind: "opening",
  amount: 50000,
  effective_date: cutoff,
  company_id: company,
  collected: 0,
  source: "Synthetic opening",
};

describe("Decision support, evidence, GRN matching, forecast & reconciliation pack", () => {
  it("matches cumulative independent acceptance with invoiced units and scope", () => {
    const match = (rs: Receipt[], invs = [invoice]) =>
      receiptMatch(invoice, po, rs, invs, cutoff);
    assert.equal(match([]).status, "Pending Evidence");
    assert.equal(match([{ ...receipt, company_id: "other" }]).status, "Pending Evidence");
    assert.equal(match([receipt]).lines[0].variance, 2000);
    assert.equal(match([receipt]).lines[0].awaitingInspection, 20);
    const rs = [receipt, { ...receipt, id: "r2", accepted: 20 }];
    assert.equal(match(rs).status, "Fully Matched");
    assert.equal(
      match(rs, [invoice, { ...invoice, id: "other-invoice" }]).status,
      "Mismatch"
    );
    assert.equal(
      receiptMatch(invoice, { ...po, vendor_id: "other" }, rs, [invoice], cutoff).status,
      "Not Matchable"
    );
  });

  it("handles Postgres numeric-string tax_rate and pending inspection quantities cleanly", () => {
    const stringTypedInv = {
      ...invoice,
      line_items: [
        {
          ...invoice.line_items![0],
          tax_rate: "0.00" as unknown as number,
          unit_price: "100.00" as unknown as number,
          quantity: "100.0000" as unknown as number,
        },
      ],
    } as unknown as Invoice;
    const stringPo = {
      ...po,
      line_items: [
        {
          ...po.line_items![0],
          tax_rate: 0,
          unit_price: 100,
          quantity: 100,
        },
      ],
    } as unknown as PurchaseOrder;
    const res = receiptMatch(
      stringTypedInv,
      stringPo,
      [{ ...receipt, received: 100, accepted: 70, rejected: 10 }],
      [stringTypedInv],
      cutoff
    );
    assert.equal(res.status, "Partially Matched");
    assert.equal(res.lines[0].awaitingInspection, 20);
    assert.equal(res.lines[0].rejected, 10);
    assert.equal(res.lines[0].gap, 30);
  });

  it("reconciles current and historical balances, later reversals, scenarios, and CSV pack without changing payments", () => {
    const inv = {
      ...invoice,
      payments: [
        { id: "p1", amount: 3000, payment_date: "2026-01-02", status: "Confirmed" },
      ],
    } as Invoice;
    assert.equal(traceInvoice(inv, cutoff).outstanding, 10000);
    assert.equal(traceInvoice(inv, "2026-01-02").outstanding, 7000);
    const before = JSON.stringify(inv);
    const f = (days: number, date: string) =>
      forecast(
        company,
        "2026-01-02",
        days,
        [{ ...opening, effective_date: "2026-01-02", amount: 12000 }],
        [inv],
        0,
        { id: inv.id, date }
      );
    assert.equal(f(0, "2026-01-02").closing, 5000);
    assert.equal(f(0, "2026-01-22").closing, 12000);
    assert.equal(f(20, "2026-01-22").closing, 5000);
    assert.equal(before, JSON.stringify(inv));

    const reversed = {
      ...inv,
      payments: [{ ...inv.payments![0], status: "Reversed", reversed_on: "2026-01-03" }],
    } as Invoice;
    assert.equal(traceInvoice(reversed, "2026-01-02").outstanding, 7000);
    assert.equal(traceInvoice(reversed, "2026-01-03").outstanding, 10000);

    const csv = buildReconciliationPackCsv({
      companyName: "=EVIL() Co",
      cutoff: "2026-01-02",
      rows: [
        {
          trace: traceInvoice(inv, "2026-01-02"),
          match: receiptMatch(inv, po, [receipt], [inv], "2026-01-02"),
        },
      ],
    });
    assert.match(csv, /^\uFEFF# RECONCILIATION PACK — '=EVIL\(\) Co/);
    assert.match(
      csv,
      /I1,2026-01-02,INR,10000,3000,7000,No,No,Partially Matched,decision-v1,No/
    );
  });

  it("shows the expected 30/60-day cash projections, excluded items, and unknown opening cash", () => {
    const inputs: CashInput[] = [
      opening,
      {
        ...opening,
        id: "r",
        kind: "receipt",
        amount: "20000.00" as unknown as number,
        collected: "0.00" as unknown as number,
        effective_date: "2026-01-21",
      },
    ];
    const dupInv = {
      ...invoice,
      id: "dup-1",
      duplicate_status: "confirmed_duplicate",
      amount: 99999,
    } as unknown as Invoice;
    const project = (days: number, delay: number, rows = inputs) =>
      forecast(
        company,
        cutoff,
        days,
        rows,
        [{ ...invoice, amount: 30000 }, dupInv],
        delay
      );
    assert.equal(project(30, 0).closing, 40000);
    assert.equal(project(30, 15).closing, 20000);
    assert.equal(project(60, 15).closing, 40000);
    assert.ok(
      project(30, 0).excluded.some(
        (e) => e.id === "dup-1" && e.reason === "confirmed_duplicate"
      )
    );
    assert.equal(project(30, 0, inputs.slice(1)).closing, null);
    assert.equal(
      project(
        30,
        0,
        inputs.map((i) => ({ ...i, company_id: "other" }))
      ).closing,
      null
    );
  });

  it("derives page evidence exclusively from unique input spans and safely parses stored evidence", () => {
    const fields = locateFields(
      {
        po_number: "PO-001",
        vendor_name: "missing",
        invoice_number: "DUP",
      } as ExtractedInvoiceData,
      ["DUP", "Order PO-001 DUP"],
      true
    );
    assert.deepEqual(
      fields.map((f) => [f.page, f.offset]),
      [
        [2, 6],
        [null, null],
        [null, null],
      ]
    );
    assert.equal(readFieldEvidence("not-json"), null);
    assert.equal(
      readFieldEvidence(JSON.stringify({ version: "wrong", fields: [] })),
      null
    );
    assert.equal(
      readFieldEvidence(JSON.stringify({ version: "intake-v1", fields }))?.length,
      3
    );
  });

  it("migration 019 uses valid $$ PL/pgSQL quoting and has matching pgTAP test plan", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "supabase/migrations/019_decision_support.sql"),
      "utf8"
    );
    assert.doesNotMatch(sql, /\bAS \$(?!\$)/m);
    assert.doesNotMatch(sql, /\bEND \$;/m);

    const testSql = readFileSync(
      resolve(process.cwd(), "supabase/tests/decision_support_test.sql"),
      "utf8"
    );
    const planMatch = testSql.match(/SELECT plan\((\d+)\);/);
    assert.ok(planMatch, "decision_support_test.sql must declare plan(N)");
    const assertions = (
      testSql.match(/\bSELECT\s+(?:is|ok|lives_ok|throws_ok)\s*\(/g) ?? []
    ).length;
    assert.equal(
      assertions,
      Number(planMatch[1]),
      `pgTAP plan(${planMatch[1]}) must equal actual assertion count (${assertions})`
    );
  });
});
