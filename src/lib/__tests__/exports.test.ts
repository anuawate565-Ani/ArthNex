import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFinancialReportCsv,
  buildForm3CdClause22AuditNote,
  buildFormMsme1Csv,
  classifyMsme1Bucket,
  escapeCsvCell,
} from "../exports.ts";
import type { Invoice, Vendor } from "../types.ts";

function vendor(overrides: Partial<Vendor> = {}): Vendor {
  return {
    id: "v1",
    company_id: "c1",
    name: "Apex Precision Tools",
    udyam_number: "UDYAM-MH-26-0048291",
    udyam_format_valid: true,
    udyam_registration_date: "2021-04-12",
    enterprise_tier: "Micro",
    activity_type: "Manufacturing",
    supplier_eligibility_status: "Eligible",
    eligibility_reason: null,
    eligibility_source: "Portal Check",
    eligibility_verified_at: "2027-02-01T00:00:00Z",
    is_43bh_eligible: true,
    created_at: "2027-02-01T00:00:00Z",
    ...overrides,
  };
}

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "i1",
    company_id: "c1",
    vendor_id: "v1",
    invoice_number: "APX-2027-0118",
    amount: 1200000,
    delivery_date: "2027-02-10",
    written_objection_date: null,
    objection_resolution_date: null,
    deemed_acceptance_date: "2027-02-10",
    acceptance_date: "2027-02-10",
    statutory_appointed_day: "2027-02-26",
    has_written_agreement: true,
    agreed_credit_days: 45,
    final_statutory_payment_deadline: "2027-03-27",
    interest_commencement_date: "2027-03-28",
    rule_applied_note: "Contractual Credit (45d)",
    status: "Pending",
    paid_date: null,
    alert_15d_sent: false,
    alert_15d_claimed_at: null,
    alert_5d_sent: false,
    alert_5d_claimed_at: null,
    created_at: "2027-02-10T00:00:00Z",
    vendor: vendor(),
    ...overrides,
  };
}

describe("Compliance Exports", () => {
  it("filters Form MSME-1 CSV to Eligible suppliers, assigns S.O. 2751(E) buckets, and includes draft notice", () => {
    const invOver45 = invoice({
      acceptance_date: "2027-02-01",
      final_statutory_payment_deadline: "2027-03-18",
    });
    const invMedium = invoice({
      id: "i2",
      invoice_number: "BHF-2027-0915",
      vendor: vendor({
        id: "v2",
        name: "Bharat Heavy Fasteners Ltd",
        enterprise_tier: "Medium",
        supplier_eligibility_status: "Not_Eligible",
        is_43bh_eligible: false,
      }),
    });

    assert.equal(
      classifyMsme1Bucket(invOver45, "2027-03-23").bucket,
      "Pending > 45 Days"
    );

    const csv = buildFormMsme1Csv({
      companyName: "Sahyadri Auto Components Pvt. Ltd.",
      invoices: [invOver45, invMedium],
      asOfDate: "2027-03-23",
    });

    assert.match(
      csv,
      /DRAFT PREPARATION EXPORT — NOT AN OFFICIAL MCA FORM MSME-1 FILING/
    );
    assert.match(csv, /APX-2027-0118/);
    assert.match(csv, /Pending > 45 Days/);
    assert.doesNotMatch(csv, /BHF-2027-0915/);
  });

  it("generates Form 3CD Clause 22 working note with disclaimers and Sec. 23 note", () => {
    const note = buildForm3CdClause22AuditNote({
      company: null,
      invoice: invoice(),
      allocation: undefined,
      taxRegime: "ITA_2025_37_2_G",
      taxSlabRate: 25.168,
      fyEndDate: "2027-03-31",
      asOfDate: "2027-03-23",
    });

    assert.match(note, /INTERNAL AUDIT WORKING NOTE — NOT AN OFFICIAL FORM 3CD FILING/);
    assert.match(note, /Section 37\(2\)\(g\) & Section 37\(3\)/);
    assert.match(note, /permanently disallowed as an income-tax deduction/i);
    assert.match(note, /Written Objection\s*:\s*Not recorded/);
  });

  it("prevents CSV formula injection and classifies Paid / Pending Acceptance buckets", () => {
    const paidEarly = invoice({
      id: "p1",
      status: "Paid",
      paid_date: "2027-02-20",
      acceptance_date: "2027-02-10",
    });
    const paidLate = invoice({
      id: "p2",
      status: "Paid",
      paid_date: "2027-04-10",
      acceptance_date: "2027-02-01",
    });
    const disputed = invoice({
      id: "d1",
      status: "Disputed",
      acceptance_date: null,
      vendor: vendor({ name: "=CMD('calc')" }),
    });

    assert.equal(
      classifyMsme1Bucket(paidEarly, "2027-03-23").bucket,
      "Paid <= 45 Days (Other / TReDS)"
    );
    // FIN-001: paid_date 2027-04-10 is AFTER cutoff 2027-03-23 -> still Pending > 45 Days on 2027-03-23;
    // Paid > 45 Days only once evaluated on or after 2027-04-10.
    assert.equal(classifyMsme1Bucket(paidLate, "2027-03-23").bucket, "Pending > 45 Days");
    assert.equal(classifyMsme1Bucket(paidLate, "2027-04-15").bucket, "Paid > 45 Days");
    assert.equal(
      classifyMsme1Bucket(disputed, "2027-03-23").bucket,
      "Pending Acceptance (Timely Sec. 2(b) Objection)"
    );

    const csv = buildFormMsme1Csv({
      companyName: "Test Co\r\n=INJECTED",
      invoices: [disputed],
      asOfDate: "2027-03-23",
    });
    assert.match(csv, /'=CMD\('calc'\)/);
    assert.doesNotMatch(csv, /^=INJECTED/m);

    assert.equal(escapeCsvCell("\t=1+1"), "'\t=1+1");
    assert.equal(escapeCsvCell("|calc"), "'|calc");
    assert.equal(escapeCsvCell("  \t|DDE"), "'  \t|DDE");
    assert.equal(escapeCsvCell(-50000), "-50000");
    assert.equal(escapeCsvCell("-CMD()"), "'-CMD()");

    const registerCsv = buildFinancialReportCsv({
      kind: "invoice_register",
      companyName: "Test Co",
      invoices: [paidEarly, disputed],
      asOfDate: "2027-03-23",
    });
    assert.match(registerCsv, /INVOICE REGISTER/);
    assert.match(registerCsv, /APX-2027-0118/);
  });

  it("(F-08) uses outstanding balances after confirmed partial payments and excludes confirmed duplicates consistently", () => {
    const partialInv = invoice({
      id: "inv-part",
      invoice_number: "PART-10L",
      amount: 1000000,
      paid_amount: 900000,
      final_statutory_payment_deadline: "2027-03-10",
    });
    const dupInv = invoice({
      id: "inv-dup",
      invoice_number: "DUP-EXCL-99",
      amount: 500000,
      duplicate_status: "confirmed_duplicate",
      final_statutory_payment_deadline: "2027-03-10",
    });

    const common = {
      companyName: "Balance Co",
      invoices: [partialInv, dupInv],
      asOfDate: "2027-03-23",
    };

    const msme1 = buildFormMsme1Csv(common);
    assert.match(msme1, /PART-10L,100000\.00/);
    assert.doesNotMatch(msme1, /DUP-EXCL-99/);

    for (const kind of [
      "invoice_register",
      "outstanding_payables",
      "overdue_invoices",
      "vendor_summary",
    ] as const) {
      const report = buildFinancialReportCsv({ ...common, kind });
      assert.match(report, /100000/, `Expected 100000 outstanding in ${kind}`);
      assert.doesNotMatch(report, /DUP-EXCL-99/, `Confirmed duplicate leaked in ${kind}`);
    }
  });
});
