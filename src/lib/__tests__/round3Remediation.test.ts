import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  computeSection16Interest,
  resolveRbiBankRate,
  runLiquidityArbitrage,
} from "../arbitrage.ts";
import { buildForm3CdClause22AuditNote } from "../exports.ts";
import { sanitizeGroqPayload } from "../extractSanitizer.ts";
import { validateInvoiceFormSubmission } from "../invoiceFormValidation.ts";
import { resetRateLimitStore } from "../rateLimit.ts";
import { parseInvoiceStructured } from "../ruleParser.ts";
import { handleAssistantQuery } from "../security/assistantHandler.ts";
import { GENERIC_ERRORS } from "../security/errors.ts";
import {
  createSessionModeStorageController,
  REMEMBER_MODE_KEY,
  TAB_SESSION_ONLY_KEY,
} from "../supabaseClient.ts";
import type { Company, Invoice, RbiBankRate, Vendor } from "../types.ts";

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

const CO_PROD = "11111111-1111-4111-8111-111111111201";
const CO_SB = "11111111-1111-4111-8111-111111111202";
const ANON_UID = "22222222-2222-4222-8222-222222222299";
const V_ID = "33333333-3333-4333-8333-333333333201";
const INV_ID = "44444444-4444-4444-8444-444444444201";

const VENDOR: Vendor = {
  id: V_ID,
  company_id: CO_PROD,
  name: "Vega CNC Works",
  udyam_number: "UDYAM-MH-26-0087312",
  udyam_format_valid: true,
  udyam_registration_date: "2022-01-01",
  enterprise_tier: "Micro",
  activity_type: "Manufacturing",
  supplier_eligibility_status: "Eligible",
  eligibility_reason: null,
  eligibility_source: "Manual",
  eligibility_verified_at: "2027-01-01T00:00:00Z",
  is_43bh_eligible: true,
  created_at: "2027-01-01T00:00:00Z",
};

const COVERED_INVOICE: Invoice = {
  id: INV_ID,
  company_id: CO_PROD,
  vendor_id: V_ID,
  vendor: VENDOR,
  invoice_number: "R3-INV-1",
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
};

const VERIFIED_2027: RbiBankRate = {
  id: "rbi-2027",
  rate_percent: 6.25,
  effective_from: "2026-12-04",
  effective_to: null,
  source_url: "https://www.rbi.org.in",
  verified_at: "2026-12-04T00:00:00Z",
  verification_status: "VERIFIED",
};

const EXPIRED_2024: RbiBankRate = {
  id: "rbi-2024",
  rate_percent: 6.75,
  effective_from: "2024-01-01",
  effective_to: "2024-12-31",
  source_url: "https://www.rbi.org.in/old",
  verified_at: "2024-01-01T00:00:00Z",
  verification_status: "VERIFIED",
};

const FUTURE_2028: RbiBankRate = {
  id: "rbi-2028",
  rate_percent: 7.0,
  effective_from: "2028-01-01",
  effective_to: null,
  source_url: "https://www.rbi.org.in/future",
  verified_at: "2027-01-01T00:00:00Z",
  verification_status: "VERIFIED",
};

const UNVERIFIED_2027: RbiBankRate = {
  ...VERIFIED_2027,
  id: "rbi-unv",
  verification_status: "UNVERIFIED",
};

describe("Round 3 Final Master Remediation Suite", () => {
  it("R3-M-01: explicit RBI rate status matrix across resolve, interest, summary, and export", () => {
    // 1. Empty rates -> unavailable (null rate, never 0 sentinel)
    assert.deepEqual(resolveRbiBankRate([], "2027-03-23", null), {
      status: "unavailable",
      ratePercent: null,
      effectiveFrom: null,
      sourceUrl: null,
      isOverride: false,
    });

    // 2. Expired rate only -> unavailable
    assert.equal(
      resolveRbiBankRate([EXPIRED_2024], "2027-03-23", null).status,
      "unavailable"
    );

    // 3. Future rate only -> unavailable
    assert.equal(
      resolveRbiBankRate([FUTURE_2028], "2027-03-23", null).status,
      "unavailable"
    );

    // 4. Unverified rate only -> unavailable
    assert.equal(
      resolveRbiBankRate([UNVERIFIED_2027], "2027-03-23", null).status,
      "unavailable"
    );

    // 5. Verified active rate -> verified
    const v = resolveRbiBankRate(
      [EXPIRED_2024, FUTURE_2028, UNVERIFIED_2027, VERIFIED_2027],
      "2027-03-23",
      null
    );
    assert.equal(v.status, "verified");
    assert.equal(v.ratePercent, 6.25);

    // 6. Explicit manual override -> override
    const o = resolveRbiBankRate([], "2027-03-23", 7.25);
    assert.equal(o.status, "override");
    assert.equal(o.ratePercent, 7.25);
    assert.equal(o.isOverride, true);

    // 7. Interest calculation & summary suppress ₹0 / 0.00% when unavailable
    const noRateInterest = computeSection16Interest({
      invoice: COVERED_INVOICE,
      rbiRates: [],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.equal(noRateInterest.rateStatus, "unavailable");
    assert.equal(noRateInterest.activeRbiRatePercent, null);
    assert.equal(noRateInterest.nominalAnnualRatePercent, null);
    assert.equal(noRateInterest.effectiveAnnualizedRatePercent, null);
    assert.equal(noRateInterest.actualAccruedInterest, null);
    assert.equal(noRateInterest.projectedInterest, null);
    assert.equal(noRateInterest.totalEstimatedInterest, null);

    const noRateSummary = runLiquidityArbitrage({
      invoices: [COVERED_INVOICE],
      availableCashBudget: 1000000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [],
      rbiOverrideRate: null,
      asOfDate: "2027-03-23",
    });
    assert.equal(noRateSummary.rateStatus, "unavailable");
    assert.equal(noRateSummary.activeRbiRatePercent, null);
    assert.equal(noRateSummary.nominalSec16RatePercent, null);
    assert.equal(noRateSummary.effectiveSec16RatePercent, null);
    assert.equal(noRateSummary.actualAccruedInterestTotal, null);
    assert.equal(noRateSummary.projectedInterestTotal, null);
    assert.equal(noRateSummary.totalEstimatedInterestExposure, null);

    const note = buildForm3CdClause22AuditNote({
      company: null,
      invoice: COVERED_INVOICE,
      allocation: noRateSummary.allocations[INV_ID],
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });
    assert.match(note, /Unavailable \(requires verified RBI Bank Rate\)/);
    assert.doesNotMatch(note, /₹0\.00/);
    assert.doesNotMatch(note, /0\.00% p\.a\./);

    // 8. Override produces valid computed totals
    const overrideSummary = runLiquidityArbitrage({
      invoices: [COVERED_INVOICE],
      availableCashBudget: 1000000,
      taxSlabRate: 25.168,
      taxRegime: "ITA_2025_37_2_G",
      rbiRates: [],
      rbiOverrideRate: 6.25,
      asOfDate: "2027-03-23",
    });
    assert.equal(overrideSummary.rateStatus, "override");
    assert.equal(overrideSummary.nominalSec16RatePercent, 18.75);
    assert.ok((overrideSummary.totalEstimatedInterestExposure ?? 0) > 0);
  });

  it("R3-M-03: rejects negative GST/subtotal/tax/other/discount across parser, sanitizer & form while keeping round_off signed", () => {
    // Rule parser: colon-less AND colon-separated negatives are NEVER flipped positive
    const negDoc = [
      "Invoice No: INV-GST-NEG",
      "Total Amount: ₹1,180",
      "Subtotal: -1000",
      "Tax Amount: -180",
      "CGST -90",
      "SGST: -90",
      "IGST: (180)",
      "Other Charges -50",
      "Discount: -20",
      "Round Off -0.50",
    ].join("\n");

    const parsed = parseInvoiceStructured(negDoc);
    assert.equal(parsed.legacy.data.subtotal, null);
    assert.equal(parsed.legacy.data.tax_amount, null);
    assert.equal(parsed.legacy.data.cgst_amount, null);
    assert.equal(parsed.legacy.data.sgst_amount, null);
    assert.equal(parsed.legacy.data.igst_amount, null);
    assert.equal(parsed.legacy.data.other_charges, null);
    assert.equal(parsed.legacy.data.discount_amount, null);
    assert.equal(parsed.legacy.data.round_off, -0.5);
    assert.ok(parsed.legacy.warnings.filter((w) => /negative/i.test(w)).length >= 7);

    // Valid zero and positive values remain intact
    const okDoc = [
      "Invoice No: INV-GST-OK",
      "Total Amount: ₹1,180.50",
      "Subtotal: 1000",
      "Tax Amount: 180",
      "CGST: 90",
      "SGST: 90",
      "IGST: 0",
      "Other Charges: 0",
      "Discount: 0",
      "Round Off: +0.50",
    ].join("\n");
    const okParsed = parseInvoiceStructured(okDoc);
    assert.equal(okParsed.legacy.data.subtotal, 1000);
    assert.equal(okParsed.legacy.data.tax_amount, 180);
    assert.equal(okParsed.legacy.data.cgst_amount, 90);
    assert.equal(okParsed.legacy.data.sgst_amount, 90);
    assert.equal(okParsed.legacy.data.igst_amount, 0);
    assert.equal(okParsed.legacy.data.other_charges, 0);
    assert.equal(okParsed.legacy.data.discount_amount, 0);
    assert.equal(okParsed.legacy.data.round_off, 0.5);

    // Sanitizer rejects negative Groq values on all 7 non-negative fields and keeps round_off signed
    const sanitized = sanitizeGroqPayload(
      {
        vendor_name: "Test Co",
        invoice_number: "S-1",
        amount: 1000,
        delivery_date: "2027-03-01",
        subtotal: -500,
        tax_amount: -90,
        cgst_amount: -45,
        sgst_amount: -45,
        igst_amount: -10,
        other_charges: -5,
        discount_amount: -1,
        round_off: -0.42,
      },
      "Vendor: Test Co\nInvoice No: S-1\nAmount: ₹1,000\nDelivery Date: 2027-03-01"
    );
    assert.equal(sanitized.data.subtotal, null);
    assert.equal(sanitized.data.tax_amount, null);
    assert.equal(sanitized.data.cgst_amount, null);
    assert.equal(sanitized.data.sgst_amount, null);
    assert.equal(sanitized.data.igst_amount, null);
    assert.equal(sanitized.data.other_charges, null);
    assert.equal(sanitized.data.discount_amount, null);
    assert.equal(sanitized.data.round_off, -0.42);

    // Form validation rejects negative cgst/sgst/igst/otherCharges, permits signed roundOff
    const baseForm = {
      vendorName: "Test Co",
      udyamNumber: null,
      udyamRegistrationDate: null,
      enterpriseTier: "Micro" as const,
      activityType: "Manufacturing" as const,
      udyamVerified: false,
      invoiceNumber: "F-1",
      amount: "1000",
      deliveryDate: "2027-03-01",
      agreedCreditDays: "30",
      writtenAgreementStatus: "yes" as const,
      hasDefectObjection: false,
      defectObjectionDate: "",
      defectReason: "",
    };
    assert.equal(
      validateInvoiceFormSubmission({ ...baseForm, cgstAmount: "-10" }).ok,
      false
    );
    assert.equal(
      validateInvoiceFormSubmission({ ...baseForm, otherCharges: "-1" }).ok,
      false
    );
    assert.equal(
      validateInvoiceFormSubmission({ ...baseForm, roundOff: "-0.75" }).ok,
      true
    );
  });

  it("R3-M-02: Tab B Judge Demo launch, refresh, and logout never demote or wipe Tab A persistent session", () => {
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

    // Unrelated origin key must survive any clear()
    sharedLocal.setItem("theme_pref", "dark");

    // 1. Tab A signs in as registered user with Remember Session enabled
    tabA.setTabEphemeralSessionMode(false);
    tabA.setRememberSessionPreference(true);
    tabA.storage.setItem("sb-auth-token", "registered-tab-a-jwt");
    assert.equal(sharedLocal.getItem("sb-auth-token"), "registered-tab-a-jwt");

    // 2. Tab B launches isolated anonymous demo (tab-local ephemeral flag ONLY!)
    tabB.setTabEphemeralSessionMode(true);
    assert.equal(tabBSession.getItem(TAB_SESSION_ONLY_KEY), "true");
    // Shared localStorage preference MUST remain "true"
    assert.equal(sharedLocal.getItem(REMEMBER_MODE_KEY), "true");
    // Tab B MUST NOT read Tab A's registered token from localStorage
    assert.equal(tabB.storage.getItem("sb-auth-token"), null);

    // 3. Tab B stores its own demo token in sessionStorage
    tabB.storage.setItem("sb-auth-token", "anon-demo-tab-b-jwt");
    assert.equal(tabBSession.getItem("sb-auth-token"), "anon-demo-tab-b-jwt");
    assert.equal(sharedLocal.getItem("sb-auth-token"), "registered-tab-a-jwt");

    // 4. Tab A refreshes token — stays cleanly in localStorage, Tab B unaffected
    tabA.storage.setItem("sb-auth-token", "registered-tab-a-refreshed");
    assert.equal(tabA.storage.getItem("sb-auth-token"), "registered-tab-a-refreshed");
    assert.equal(tabB.storage.getItem("sb-auth-token"), "anon-demo-tab-b-jwt");

    // 5. Tab B signs out (removeItem + clear) — Tab A and unrelated origin keys remain intact!
    tabB.storage.removeItem("sb-auth-token");
    tabB.storage.clear();
    assert.equal(tabB.storage.getItem("sb-auth-token"), null);
    assert.equal(tabA.storage.getItem("sb-auth-token"), "registered-tab-a-refreshed");
    assert.equal(sharedLocal.getItem("theme_pref"), "dark");
    assert.equal(sharedLocal.getItem(REMEMBER_MODE_KEY), "true");
  });

  it("R3-H-01: blocks anonymous demo users from querying non-sandbox companies via /api/assistant", async () => {
    resetRateLimitStore();
    const res = await handleAssistantQuery(
      new Request("https://app.example/api/assistant", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://app.example",
          authorization: "Bearer anon-tok",
        },
        body: JSON.stringify({
          companyId: CO_PROD,
          question: "Show total payables",
          asOfDate: "2027-03-23",
        }),
      }),
      {
        authVerifier: {
          async getUser() {
            return {
              user: { id: ANON_UID, isAnonymous: true, emailConfirmed: false },
              error: false,
            };
          },
        },
        repo: {
          findAuthorizedCompany: async () =>
            ({
              id: CO_PROD,
              owner_id: ANON_UID,
              is_sandbox: false,
              name: "Production Co",
              tax_regime: "ITA_2025_37_2_G",
              tax_slab_rate: 25.168,
              available_cash_budget: 0,
              rbi_bank_rate_override: null,
              created_at: "2027-01-01T00:00:00Z",
            }) satisfies Company,
          loadCompanyWorkspace: async () => ({
            invoices: [COVERED_INVOICE],
            purchaseOrders: [],
            rbiRates: [VERIFIED_2027],
          }),
        },
      }
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.error, GENERIC_ERRORS.anonymousForbidden);

    // Ensure route handler code no longer references PUBLIC_DEMO_COMPANY_ID
    const routeSrc = readFileSync(
      resolve(process.cwd(), "src/app/api/assistant/route.ts"),
      "utf8"
    );
    const routeCodeOnly = routeSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(routeCodeOnly, /PUBLIC_DEMO_COMPANY_ID/);
    assert.match(routeCodeOnly, /\.eq\("owner_id",\s*userId\)/);
  });

  it("R3-L-02 & R3-L-04: removes dead sandbox ternary in alertsHandler and renders Demo Simulation badges", () => {
    const alertsSrc = readFileSync(
      resolve(process.cwd(), "src/lib/security/alertsHandler.ts"),
      "utf8"
    );
    assert.doesNotMatch(alertsSrc, /ownedCompany\.is_sandbox\s*\?/);

    const loginSrc = readFileSync(
      resolve(process.cwd(), "src/app/login/page.tsx"),
      "utf8"
    );
    const loginCodeOnly = loginSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.match(loginCodeOnly, /setTabEphemeralSessionMode\(true\)/);
    assert.doesNotMatch(loginCodeOnly, /setRememberSessionPreference\(false\)/);

    for (const rel of [
      "src/components/AssistantView.tsx",
      "src/components/AssistantDrawer.tsx",
      "src/components/AddInvoiceDrawer.tsx",
    ]) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      assert.match(src, /demoSimulated/, `${rel} must track demoSimulated`);
      assert.match(src, /Demo Simulation/, `${rel} must display Demo Simulation badge`);
    }
    assert.ok(CO_SB.length > 0);
  });
});
