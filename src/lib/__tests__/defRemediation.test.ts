import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { computeSection16Interest, runLiquidityArbitrage } from "../arbitrage.ts";
import {
  buildFinancialReportCsv,
  buildForm3CdClause22AuditNote,
  buildFormMsme1Csv,
} from "../exports.ts";
import { parseInvoiceStructured } from "../ruleParser.ts";
import { computePortfolioCashSummary } from "../paymentLedger.ts";
import {
  createSessionModeStorageController,
  REMEMBER_MODE_KEY,
  TAB_NO_REMEMBER_KEY,
} from "../supabaseClient.ts";
import type { Invoice, RbiBankRate, Vendor } from "../types.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const VENDOR: Vendor = {
  id: "33333333-3333-4333-8333-333333333301",
  company_id: "11111111-1111-4111-8111-111111111301",
  name: "Apex Precision Tools",
  udyam_number: "UDYAM-MH-26-0048291",
  udyam_format_valid: true,
  udyam_registration_date: "2021-04-12",
  enterprise_tier: "Micro",
  activity_type: "Manufacturing",
  supplier_eligibility_status: "Eligible",
  eligibility_reason: null,
  eligibility_source: "Synthetic Demo Fixture",
  eligibility_verified_at: "2027-01-01T00:00:00Z",
  is_43bh_eligible: true,
  created_at: "2027-01-01T00:00:00Z",
};

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "44444444-4444-4444-8444-444444444301",
    company_id: VENDOR.company_id,
    vendor_id: VENDOR.id,
    vendor: VENDOR,
    invoice_number: "DEF-INV-1",
    amount: 500000,
    delivery_date: "2027-01-10",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2027-01-10",
    acceptance_date: "2027-01-10",
    statutory_appointed_day: "2027-01-26",
    has_written_agreement: true,
    agreed_credit_days: 30,
    final_statutory_payment_deadline: "2027-02-09",
    interest_commencement_date: "2027-02-10",
    rule_applied_note: "Written 30d",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-01-10T00:00:00Z",
    ...overrides,
  };
}

const RATE_FEB_ONLY: RbiBankRate = {
  id: "rbi-feb",
  rate_percent: 6.25,
  effective_from: "2027-01-01",
  effective_to: "2027-02-28",
  source_url: "https://www.rbi.org.in",
  verified_at: "2027-01-01T00:00:00Z",
  verification_status: "VERIFIED",
};

describe("Independent Audit DEF-01 through DEF-08 Regression Suite", () => {
  it("DEF-01: non-remembered registered login in Tab B never demotes, reads, overwrites, or clears Tab A persistent session", () => {
    const sharedLocal = new MemoryStorage();
    const tabASession = new MemoryStorage();
    const tabBSession = new MemoryStorage();
    const listeners: Array<
      (ev: { key: string | null; newValue: string | null }) => void
    > = [];

    const tabA = createSessionModeStorageController({
      localStorage: sharedLocal,
      sessionStorage: tabASession,
      useGlobalCache: false,
      onStorageChange: (h) => listeners.push(h),
    });
    const tabB = createSessionModeStorageController({
      localStorage: sharedLocal,
      sessionStorage: tabBSession,
      useGlobalCache: false,
      onStorageChange: (h) => listeners.push(h),
    });

    sharedLocal.setItem("unrelated_pref", "keep-me");

    // Tab A signs in with Remember Session = true
    tabA.setTabEphemeralSessionMode(false);
    tabA.setRememberSessionPreference(true);
    tabA.storage.setItem("sb-auth-token", "tab-a-persistent-jwt");

    // Tab B signs in as a registered user with Remember Session = false
    tabB.setTabEphemeralSessionMode(false);
    tabB.setRememberSessionPreference(false);

    // Must stay strictly tab-local; must NOT broadcast "false" into shared localStorage
    assert.equal(tabBSession.getItem(TAB_NO_REMEMBER_KEY), "true");
    assert.equal(sharedLocal.getItem(REMEMBER_MODE_KEY), "true");
    assert.equal(tabB.getRememberSessionPreference(), false);
    assert.equal(tabA.getRememberSessionPreference(), true);

    // Tab B must NOT read Tab A's persistent token from localStorage
    assert.equal(tabB.storage.getItem("sb-auth-token"), null);

    // Tab B stores and removes its own token in sessionStorage only
    tabB.storage.setItem("sb-auth-token", "tab-b-session-jwt");
    assert.equal(tabBSession.getItem("sb-auth-token"), "tab-b-session-jwt");
    assert.equal(sharedLocal.getItem("sb-auth-token"), "tab-a-persistent-jwt");

    // Even if a storage event flips localStorage to "false", active sessionStorage mode
    // must never read or clear localStorage
    sharedLocal.setItem(REMEMBER_MODE_KEY, "false");
    for (const l of listeners) l({ key: REMEMBER_MODE_KEY, newValue: "false" });
    tabB.storage.removeItem("sb-auth-token");
    tabB.storage.clear();
    assert.equal(sharedLocal.getItem("sb-auth-token"), "tab-a-persistent-jwt");
    assert.equal(sharedLocal.getItem("unrelated_pref"), "keep-me");

    // Tab B switching back to Remember Session = true clears its tab-local override
    tabB.setRememberSessionPreference(true);
    assert.equal(tabBSession.getItem(TAB_NO_REMEMBER_KEY), null);
    assert.equal(sharedLocal.getItem(REMEMBER_MODE_KEY), "true");
  });

  it("DEF-02: AddInvoiceDrawer visibly and accessibly renders extraction warnings", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/AddInvoiceDrawer.tsx"),
      "utf8"
    );
    assert.match(src, /extractNotice\.warnings\.length > 0/);
    assert.match(src, /extractNotice\.warnings\.map/);
    assert.match(src, /role="status"/);
    assert.match(src, /aria-live="polite"/);
  });

  it("DEF-03: non-overdue future invoice never wipes overdue accrued totals; asOfDate gap does not wipe valid anchor totals", () => {
    const overdueInv = makeInvoice({
      id: "inv-overdue",
      invoice_number: "OVR-1",
      interest_commencement_date: "2027-02-10",
      final_statutory_payment_deadline: "2027-02-09",
      status: "Pending",
    });
    const futureNotDueInv = makeInvoice({
      id: "inv-future",
      invoice_number: "FUT-1",
      interest_commencement_date: "2027-06-01",
      final_statutory_payment_deadline: "2027-05-31",
      status: "Pending",
    });

    const futureInterest = computeSection16Interest({
      invoice: futureNotDueInv,
      rbiRates: [RATE_FEB_ONLY],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.equal(futureInterest.daysOverdue, 0);
    assert.equal(futureInterest.actualAccruedInterest, 0);
    assert.equal(futureInterest.projectedInterest, 0);

    // RATE_FEB_ONLY covers overdueInv's commencement date (2027-02-10) but NOT asOfDate (2027-03-23)
    const summary = runLiquidityArbitrage({
      invoices: [overdueInv, futureNotDueInv],
      availableCashBudget: 1000000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [RATE_FEB_ONLY],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.ok((summary.actualAccruedInterestTotal ?? 0) > 0);
    assert.ok((summary.projectedInterestTotal ?? 0) > 0);
    assert.ok((summary.totalEstimatedInterestExposure ?? 0) > 0);

    // Manual override input enforces [1, 20] bounds and renders Manual Override badge
    const optSrc = readFileSync(
      resolve(process.cwd(), "src/components/LiquidityOptimizer.tsx"),
      "utf8"
    );
    assert.match(optSrc, /Manual Override/);
    assert.match(optSrc, /v < 1 \|\| v > 20/);
    assert.match(optSrc, /Enter a rate between 1% and 20%/);
  });

  it("DEF-04: optional GST parsing emits warnings on malformed/conflicting lines, parses Round Off: + 0.50, and flags ambiguous hyphen separators", () => {
    const malformed = parseInvoiceStructured("Invoice No: D4-1\nCGST: --90");
    assert.equal(malformed.legacy.data.cgst_amount, null);
    assert.ok(
      malformed.legacy.warnings.some((w) => /cgst_amount/i.test(w)),
      "malformed CGST must emit warning"
    );

    const conflicting = parseInvoiceStructured("Invoice No: D4-2\nCGST: 90\nCGST: -50");
    assert.equal(conflicting.legacy.data.cgst_amount, null);
    assert.ok(
      conflicting.legacy.warnings.some((w) => /cgst_amount/i.test(w)),
      "conflicting CGST lines must emit warning and return null"
    );

    const differing = parseInvoiceStructured("Invoice No: D4-3\nSGST: 90\nSGST: 120");
    assert.equal(differing.legacy.data.sgst_amount, null);
    assert.ok(differing.legacy.warnings.some((w) => /Conflicting sgst_amount/i.test(w)));

    const plusSpace = parseInvoiceStructured("Invoice No: D4-4\nRound Off: + 0.50");
    assert.equal(plusSpace.legacy.data.round_off, 0.5);

    const ambiguousSep = parseInvoiceStructured("Invoice No: D4-5\nSubtotal - ₹1,000");
    assert.equal(ambiguousSep.legacy.data.subtotal, null);
    assert.ok(
      ambiguousSep.legacy.warnings.some((w) => /Ambiguous hyphen separator/i.test(w)),
      "hyphen separator before currency must emit ambiguous separator warning"
    );

    const badRoundOff = parseInvoiceStructured("Invoice No: D4-6\nRound Off: +-0.50");
    assert.equal(badRoundOff.legacy.data.round_off, null);
    assert.ok(badRoundOff.legacy.warnings.some((w) => /round_off/i.test(w)));
  });

  it("DEF-05: paid_invoices CSV keeps Paid Date strictly typed and reports Partial in Status column", () => {
    const partialInv = makeInvoice({
      id: "inv-partial",
      invoice_number: "PART-1",
      amount: 100000,
      paid_amount: 40000,
      status: "Pending",
      paid_date: null,
      payments: [
        {
          id: "pay-1",
          company_id: VENDOR.company_id,
          invoice_id: "inv-partial",
          payment_date: "2027-03-10",
          amount: 40000,
          payment_mode: "NEFT",
          reference_number: "UTR-1",
          status: "Confirmed",
          notes: null,
          created_at: "2027-03-10T00:00:00Z",
        },
      ],
    });
    const paidWithDate = makeInvoice({
      id: "inv-paid-date",
      invoice_number: "PAID-1",
      amount: 50000,
      status: "Paid",
      paid_date: "2027-03-15",
    });

    const csv = buildFinancialReportCsv({
      kind: "paid_invoices",
      companyName: "Test Co",
      invoices: [partialInv, paidWithDate],
      asOfDate: "2027-03-23",
    });

    assert.doesNotMatch(csv, /Partial \/ Unsettled/);
    const lines = csv.split(/\r?\n/);
    const partialRow = lines.find((l) => l.includes("PART-1")) ?? "";
    const paidRow = lines.find((l) => l.includes("PAID-1")) ?? "";
    assert.match(partialRow, /,,Partial$/);
    assert.match(paidRow, /,2027-03-15,Paid$/);
  });

  it("DEF-06: HelpCenterView distinguishes workspace modes and removes hardcoded Operational claims", () => {
    const helpSrc = readFileSync(
      resolve(process.cwd(), "src/components/HelpCenterView.tsx"),
      "utf8"
    );
    assert.match(helpSrc, /Private Registered Workspace/);
    assert.match(helpSrc, /Isolated Sandbox/);
    assert.match(helpSrc, /Read-Only Demo/);
    assert.doesNotMatch(helpSrc, /Deterministic Arbitrage.*ok:\s*true/);
    assert.doesNotMatch(helpSrc, /Form MSME-1 Exports.*ok:\s*true/);
  });

  it("DEF-07: Alert bell opens AlertPreviewModal, removes dead AssistantDrawer mount, and fixes sandbox alert copy", () => {
    const pageSrc = readFileSync(resolve(process.cwd(), "src/app/page.tsx"), "utf8");
    const topBarSrc = readFileSync(
      resolve(process.cwd(), "src/components/TopBar.tsx"),
      "utf8"
    );
    const modalSrc = readFileSync(
      resolve(process.cwd(), "src/components/AlertPreviewModal.tsx"),
      "utf8"
    );

    assert.match(pageSrc, /onTriggerBellAlerts=\{\(\) => setAlertsOpen\(true\)\}/);
    assert.doesNotMatch(pageSrc, /AssistantDrawer/);
    assert.doesNotMatch(pageSrc, /handleTriggerBellAlerts/);
    assert.match(topBarSrc, /disabled in Judge Demo sandbox/i);
    assert.match(modalSrc, /disabled in the public Judge Demo\s+sandbox/i);
    assert.match(modalSrc, /disabled=\{sending \|\| isSandboxActive\}/);
  });

  it("DEF-08: page.tsx guards runLiquidityArbitrage with try/catch and documents daily retry SLA", () => {
    const pageSrc = readFileSync(resolve(process.cwd(), "src/app/page.tsx"), "utf8");
    const routeSrc = readFileSync(
      resolve(process.cwd(), "src/app/api/process-alert-retries/route.ts"),
      "utf8"
    );
    const readinessSrc = readFileSync(
      resolve(process.cwd(), "RELEASE_READINESS.md"),
      "utf8"
    );

    assert.match(pageSrc, /try\s*\{\s*return\s*\{\s*summary:\s*runLiquidityArbitrage/);
    assert.match(pageSrc, /Financial calculation paused due to invalid invoice data/);
    assert.match(routeSrc, /up to ~24 hours/i);
    assert.match(readinessSrc, /up to 24 hours/i);
  });

  it("Synthetic vendor verification badge is clearly distinguished from live external verification", () => {
    const ledgerSrc = readFileSync(
      resolve(process.cwd(), "src/components/InvoiceLedgerTable.tsx"),
      "utf8"
    );
    const vendorsSrc = readFileSync(
      resolve(process.cwd(), "src/components/VendorsView.tsx"),
      "utf8"
    );
    assert.match(ledgerSrc, /Synthetic Verified/);
    assert.match(ledgerSrc, /Self-Verified/);
    assert.match(ledgerSrc, /no live Udyam, GST, or MCA API is queried/i);
    assert.match(vendorsSrc, /Self-Verified MSMEs/);
  });

  it("Fresh registered workspace UX: empty workspace produces zero financial metrics, neutral fallbacks, and gates synthetic fixtures behind sandbox mode", () => {
    // 1. Empty registered workspace computations yield zero payables/overdue/tax shield
    const emptyPortfolio = computePortfolioCashSummary({
      invoices: [],
      asOfDate: "2027-03-23",
    });
    assert.equal(emptyPortfolio.totalBilled, 0);
    assert.equal(emptyPortfolio.totalConfirmedPaid, 0);
    assert.equal(emptyPortfolio.totalOutstanding, 0);
    assert.equal(emptyPortfolio.overdueAmount, 0);
    assert.equal(emptyPortfolio.overdueCount, 0);
    assert.deepEqual(emptyPortfolio.monthlySeries, []);

    const emptySummary = runLiquidityArbitrage({
      invoices: [],
      availableCashBudget: 0,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [RATE_FEB_ONLY],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.equal(emptySummary.totalPayables, 0);
    assert.equal(emptySummary.estimatedTaxImpactProtected, 0);
    assert.equal(emptySummary.unfundedTaxExposure, 0);

    // 2. Neutral fallback company name in exports (no "Demo Workspace" / "Sahyadri" defaults)
    const emptyMsme1 = buildFormMsme1Csv({
      companyName: "ArthNex Workspace",
      invoices: [],
      asOfDate: "2027-03-23",
    });
    assert.doesNotMatch(emptyMsme1, /Sahyadri/);
    const note = buildForm3CdClause22AuditNote({
      company: null,
      invoice: makeInvoice(),
      allocation: undefined,
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });
    assert.match(note, /Prepared For Company\s+:\s+ArthNex Workspace/);
    assert.doesNotMatch(note, /Demo Workspace/);

    // 3. DashboardView conditionally gates all sparklines & Tax-Shield SVG curve
    const dashSrc = readFileSync(
      resolve(process.cwd(), "src/components/DashboardView.tsx"),
      "utf8"
    );
    assert.match(
      dashSrc,
      /activeInvoices\.length > 0 && portfolio\.totalOutstanding > 0/
    );
    assert.match(dashSrc, /activeInvoices\.length > 0 && portfolio\.overdueAmount > 0/);
    assert.match(
      dashSrc,
      /activeInvoices\.length > 0 &&\s*\(openDiscrepancyCount > 0 \|\| poMismatchCount > 0\)/
    );
    assert.match(dashSrc, /activeInvoices\.length > 0 && criticalTotal > 0/);
    assert.match(
      dashSrc,
      /activeInvoices\.length > 0 && summary\.estimatedTaxImpactProtected > 0/
    );
    assert.match(dashSrc, /Add eligible MSME invoices to model tax-shield protection/);

    // 4. Registered workspace starts with 0 cash budget and neutral export/UI fallbacks
    const pageSrc = readFileSync(resolve(process.cwd(), "src/app/page.tsx"), "utf8");
    assert.match(pageSrc, /useState<number>\(0\)/);
    assert.doesNotMatch(pageSrc, /Sahyadri Auto Components Pvt\. Ltd\./);
    assert.doesNotMatch(pageSrc, /"Demo Workspace"/);

    // 5. Try Sample PO is restricted to isSandboxActive and optional sandbox is clearly labeled
    const drawerSrc = readFileSync(
      resolve(process.cwd(), "src/components/AddInvoiceDrawer.tsx"),
      "utf8"
    );
    assert.match(drawerSrc, /\{isSandboxActive && \(\s*<button/);
    assert.match(drawerSrc, /Try Sample Purchase Order \(Synthetic Demo\)/);
    assert.doesNotMatch(drawerSrc, /placeholder="e\.g\. Deccan Precision/);

    const sidebarSrc = readFileSync(
      resolve(process.cwd(), "src/components/SidebarNav.tsx"),
      "utf8"
    );
    assert.match(sidebarSrc, /Try Optional Demo Sandbox/);
    assert.match(sidebarSrc, /Optional:/);

    const optSrc = readFileSync(
      resolve(process.cwd(), "src/components/LiquidityOptimizer.tsx"),
      "utf8"
    );
    assert.match(optSrc, /No tax impact modeled yet \(₹0 payables in workspace\)\./);

    const vendorsSrc = readFileSync(
      resolve(process.cwd(), "src/components/VendorsView.tsx"),
      "utf8"
    );
    assert.match(vendorsSrc, /No vendors recorded in this workspace yet\./);
    assert.match(vendorsSrc, /No vendor tier data available yet\./);
  });
});
