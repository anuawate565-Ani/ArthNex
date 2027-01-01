import { diffDaysIso } from "./arbitrage.ts";
import { formatInr } from "./formatters.ts";
import {
  findScopedPurchaseOrderForInvoice,
  getDuplicateDisplayLabel,
  isActiveFinancialInvoice,
  isConfirmedDuplicate,
  isInDuplicateReviewQueue,
  isSameCompanyAndVendor,
} from "./invoicePolicy.ts";
import {
  computeInvoiceBalance,
  computeInvoiceDisplayBalances,
  getAsOfPaidDate,
  isActiveOverdueInvoice,
  resolveHistoricalInvoiceStatus,
} from "./paymentLedger.ts";
import type {
  Company,
  Invoice,
  InvoiceAllocation,
  PurchaseOrder,
  TaxRegime,
  Vendor,
} from "./types.ts";

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const normalized = String(value).replace(/[\r\n]+/g, " ");
  // Neutralize spreadsheet formula triggers even when preceded by whitespace/control chars
  // (includes DDE pipe '|' and classic '= + - @' prefixes for string cells)
  const safe = /^[\s\u0000-\u001F]*[=+\-@|]/.test(normalized)
    ? `'${normalized}`
    : normalized;
  if (/[",]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function sanitizeCommentValue(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F]+/g, " ").trim();
}

export type Msme1Bucket =
  | "Paid <= 45 Days (Other / TReDS)"
  | "Paid > 45 Days"
  | "Pending <= 45 Days"
  | "Pending > 45 Days"
  | "Pending Acceptance (Timely Sec. 2(b) Objection)";

export function classifyMsme1Bucket(
  invoice: Invoice,
  asOfDate: string
): {
  bucket: Msme1Bucket;
  elapsedDays: number | null;
  asOfStatus: "Paid" | "Partial" | "Disputed" | "Pending";
  asOfPaidDate: string | null;
  historyIncomplete: boolean;
} {
  const bal = computeInvoiceBalance(invoice, invoice.payments, asOfDate);
  const asOfPaidDate = getAsOfPaidDate(invoice, invoice.payments, asOfDate);
  const asOfStatus = resolveHistoricalInvoiceStatus(invoice, invoice.payments, asOfDate);

  if (!invoice.acceptance_date) {
    return {
      bucket: "Pending Acceptance (Timely Sec. 2(b) Objection)",
      elapsedDays: null,
      asOfStatus,
      asOfPaidDate,
      historyIncomplete: bal.historyIncomplete,
    };
  }

  // FIN-001: Only treat the invoice as Paid if it was actually settled on or before asOfDate.
  if (bal.isFullyPaid && asOfPaidDate) {
    const elapsed = Math.max(0, diffDaysIso(invoice.acceptance_date, asOfPaidDate));
    return {
      bucket: elapsed <= 45 ? "Paid <= 45 Days (Other / TReDS)" : "Paid > 45 Days",
      elapsedDays: elapsed,
      asOfStatus,
      asOfPaidDate,
      historyIncomplete: bal.historyIncomplete,
    };
  }

  const elapsed = Math.max(0, diffDaysIso(invoice.acceptance_date, asOfDate));
  return {
    bucket: elapsed <= 45 ? "Pending <= 45 Days" : "Pending > 45 Days",
    elapsedDays: elapsed,
    asOfStatus,
    asOfPaidDate: null,
    historyIncomplete: bal.historyIncomplete,
  };
}

export function buildFormMsme1Csv(params: {
  companyName: string;
  invoices: Invoice[];
  asOfDate: string;
}): string {
  const headerLines = [
    "# DRAFT PREPARATION EXPORT — NOT AN OFFICIAL MCA FORM MSME-1 FILING",
    `# Company: ${sanitizeCommentValue(params.companyName)} | As-Of Date: ${sanitizeCommentValue(params.asOfDate)} | Scope: MCA S.O. 368(E) & S.O. 2751(E) (Micro & Small Mfg/Service Suppliers Only)`,
    "# Note: No NIL return required under S.O. 2751(E) when zero MSE dues exceed 45 days; confirm mid-period >45d settlements with Company Secretary.",
    "# Missing Official-Template Fields (Not Captured — Do Not Assume): Supplier PAN, Official MCA SRN / Filing Period Reference, Buyer CIN/LLPIN, and Authorised Signatory DSC metadata must be completed in the official MCA V3 portal before filing.",
  ];

  const columns = [
    "Invoice UUID",
    "Supplier Name",
    "Udyam Number",
    "Udyam Verification Status",
    "Enterprise Tier",
    "Activity Type",
    "Invoice Number",
    "Principal Amount (INR)",
    "Delivery Date",
    "Acceptance / Deemed Acceptance Date",
    "Statutory Payment Deadline",
    "Payment Status",
    "Paid Date",
    "Days From Acceptance",
    "MCA S.O. 2751(E) Disclosure Bucket",
    "Reason for Delay / Legal Note",
  ];

  const eligibleInvoices = params.invoices.filter(
    (inv) => inv.vendor?.is_43bh_eligible === true && isActiveFinancialInvoice(inv)
  );

  const rows = eligibleInvoices.map((inv) => {
    const { bucket, elapsedDays, asOfStatus, asOfPaidDate, historyIncomplete } =
      classifyMsme1Bucket(inv, params.asOfDate);
    const bal = computeInvoiceBalance(inv, inv.payments, params.asOfDate);
    const reportAmount = bal.isFullyPaid ? bal.totalAmount : bal.outstandingAmount;
    const baseDelayReason =
      asOfStatus === "Disputed"
        ? `Clock paused under Sec. 2(b): written defect objection on ${inv.written_objection_date ?? "record"}`
        : bucket === "Pending > 45 Days" || bucket === "Paid > 45 Days"
          ? (inv.rule_applied_note ?? "Delayed beyond 45 days from acceptance")
          : (inv.rule_applied_note ?? "Within 45-day statutory window");
    const delayReason = historyIncomplete
      ? `${baseDelayReason} [INCOMPLETE HISTORY: legacy payment dates missing]`
      : baseDelayReason;

    return [
      inv.id,
      inv.vendor?.name ?? "",
      inv.vendor?.udyam_number ?? "",
      inv.vendor?.eligibility_verified_at
        ? `Verified (${inv.vendor.eligibility_verified_at.slice(0, 10)})`
        : "Unverified",
      inv.vendor?.enterprise_tier ?? "",
      inv.vendor?.activity_type ?? "",
      inv.invoice_number,
      reportAmount.toFixed(2),
      inv.delivery_date,
      inv.acceptance_date ?? "Pending Defect Removal",
      inv.final_statutory_payment_deadline ?? "Pending Defect Removal",
      asOfStatus,
      asOfPaidDate ?? "",
      elapsedDays !== null ? elapsedDays : "N/A",
      bucket,
      delayReason,
    ]
      .map(escapeCsvCell)
      .join(",");
  });

  return formatCsvWithBom(
    [...headerLines, columns.map(escapeCsvCell).join(","), ...rows].join("\r\n"),
    true
  );
}

export function buildForm3CdClause22AuditNote(params: {
  company: Company | null;
  invoice: Invoice;
  allocation: InvoiceAllocation | undefined;
  taxRegime: TaxRegime;
  taxSlabRate: number;
  fyEndDate: string;
  asOfDate: string;
}): string {
  const { invoice, allocation, company, taxRegime, taxSlabRate, fyEndDate, asOfDate } =
    params;

  const provisionText =
    taxRegime === "ITA_1961_43BH"
      ? "Income-tax Act, 1961 — Section 43B(h) (applicable through FY 2025-26)"
      : "Income-tax Act, 2025 (Act 30 of 2025) — Section 37(2)(g) & Section 37(3) (applicable FY 2026-27 onward)";

  const verificationLabel = invoice.vendor?.eligibility_verified_at
    ? `Portal / Certificate Confirmed on ${invoice.vendor.eligibility_verified_at.slice(0, 10)} (${invoice.vendor.eligibility_source ?? "User Confirmed"})`
    : invoice.vendor?.udyam_format_valid
      ? "UNVERIFIED (Udyam syntax valid only — portal verification pending)"
      : "UNVERIFIED / EXEMPT";

  const taxImpact = allocation?.estimatedTaxImpact ?? 0;
  const interest = allocation?.interest;
  const rateStatus = interest?.rateStatus ?? "unavailable";
  const hasVerifiedRate =
    rateStatus !== "unavailable" &&
    interest?.activeRbiRatePercent !== null &&
    interest?.nominalAnnualRatePercent !== null &&
    interest?.effectiveAnnualizedRatePercent !== null;
  const accruedInt =
    hasVerifiedRate && interest?.actualAccruedInterest !== null
      ? (interest?.actualAccruedInterest ?? null)
      : null;
  const projectedInt =
    hasVerifiedRate && interest?.projectedInterest !== null
      ? (interest?.projectedInterest ?? null)
      : null;
  const rateSourceText = hasVerifiedRate
    ? rateStatus === "override"
      ? "Manual Scenario Override"
      : `Verified RBI rate effective ${interest?.rateEffectiveFrom ?? "unknown"}${interest?.rateSourceUrl ? ` (${interest.rateSourceUrl})` : ""}`
    : "Unavailable — no verified RBI Bank Rate effective for this evaluation date";
  const sec16RateLine = hasVerifiedRate
    ? `${interest!.nominalAnnualRatePercent!.toFixed(2)}% p.a. nominal (${interest!.effectiveAnnualizedRatePercent!.toFixed(2)}% effective annualized, monthly rests)`
    : "Unavailable (no verified RBI Bank Rate configured)";
  const accruedIntLine =
    accruedInt !== null
      ? `${formatInr(accruedInt, 2)} (to ${asOfDate})`
      : "Unavailable (requires verified RBI Bank Rate)";
  const projectedIntLine =
    projectedInt !== null
      ? `${formatInr(projectedInt, 2)} (estimate subject to MSEFC adjudication)`
      : "Unavailable (requires verified RBI Bank Rate)";

  const asOfStatus = resolveHistoricalInvoiceStatus(invoice, invoice.payments, asOfDate);
  const asOfPaidDate = getAsOfPaidDate(invoice, invoice.payments, asOfDate);
  const settlementLine =
    asOfStatus === "Paid"
      ? `Paid${asOfPaidDate ? ` (Paid ${asOfPaidDate})` : " (Date not recorded)"}`
      : asOfStatus;

  return [
    "========================================================================",
    "INTERNAL AUDIT WORKING NOTE — NOT AN OFFICIAL FORM 3CD FILING",
    "Tax Audit Clause 22 Working Paper (MSMED Act Sec. 15/16/23 & Tax Deferral)",
    "========================================================================",
    `Prepared For Company   : ${company?.name ?? "ArthNex Workspace"}`,
    `As-Of Evaluation Date  : ${asOfDate} (FY Cutoff: ${fyEndDate})`,
    `Active Tax Provision   : ${provisionText}`,
    `Configured Tax Rate    : ${taxSlabRate.toFixed(3)}%`,
    "",
    "1. SUPPLIER CLASSIFICATION & UDYAM VERIFICATION",
    `   Vendor Name         : ${invoice.vendor?.name ?? "Unknown"}`,
    `   Udyam Number        : ${invoice.vendor?.udyam_number ?? "None Provided"}`,
    `   Udyam Reg. Date     : ${invoice.vendor?.udyam_registration_date ?? "Not Recorded"}`,
    `   Enterprise Tier     : ${invoice.vendor?.enterprise_tier ?? "Unknown"}`,
    `   Activity Type       : ${invoice.vendor?.activity_type ?? "Unknown"}`,
    `   Eligibility Status  : ${invoice.vendor?.supplier_eligibility_status ?? "Pending_Verification"}`,
    `   Verification Record : ${verificationLabel}`,
    "",
    "2. INVOICE & STATUTORY DEADLINE TRAIL (SEC. 2(b) & SEC. 15)",
    `   Invoice UUID        : ${invoice.id}`,
    `   Invoice Number      : ${invoice.invoice_number}`,
    `   Principal Amount    : ${formatInr(Number(invoice.amount), 2)}`,
    `   Delivery Date       : ${invoice.delivery_date}`,
    `   Written Objection   : ${invoice.written_objection_date ?? "Not recorded"}`,
    `   Objection Resolved  : ${invoice.objection_resolution_date ?? "N/A"}`,
    `   Deemed Acceptance   : ${invoice.deemed_acceptance_date ?? "N/A (Objection Raised)"}`,
    `   Acceptance Date     : ${invoice.acceptance_date ?? "Pending Defect Removal"}`,
    `   Appointed Day       : ${invoice.statutory_appointed_day ?? "Pending Defect Removal"}`,
    `   Written Agreement?  : ${invoice.has_written_agreement ? `Yes (${invoice.agreed_credit_days}d contractual)` : "No (15-day unwritten cap)"}`,
    `   Final Deadline      : ${invoice.final_statutory_payment_deadline ?? "Pending Defect Removal"}`,
    `   Interest Starts     : ${invoice.interest_commencement_date ?? "Pending Defect Removal"}`,
    `   Rule Applied        : ${invoice.rule_applied_note ?? "N/A"}`,
    `   Settlement Status   : ${settlementLine}`,
    `   GST Breakdown (INR) : CGST=${invoice.cgst_amount ?? "N/A"} | SGST=${invoice.sgst_amount ?? "N/A"} | IGST=${invoice.igst_amount ?? "N/A"} | Other Charges=${invoice.other_charges ?? "N/A"} | Round-Off=${invoice.round_off ?? "N/A"}`,
    `   Duplicate Status    : ${getDuplicateDisplayLabel(invoice.duplicate_status)}${isConfirmedDuplicate(invoice) ? " (excluded from active payables)" : ""}`,
    "",
    "3. TAX TIMING DEFERRAL & SEC. 16 COMPOUND INTEREST ESTIMATE",
    `   Optimizer Decision  : ${allocation?.category ?? invoice.status}`,
    `   Decision Rationale  : ${allocation?.reason ?? "N/A"}`,
    `   Estimated Tax Impact: ${formatInr(taxImpact, 2)} (Timing deferral to year of actual payment; not permanent tax loss)`,
    `   Sec. 16 Rate (3xRBI): ${sec16RateLine}`,
    `   Rate Source         : ${rateSourceText}`,
    `   Actual Accrued Int. : ${accruedIntLine}`,
    `   Projected +30d Int. : ${projectedIntLine}`,
    "   Sec. 23 Tax Rule    : Interest payable under Sec. 16 is permanently disallowed as an income-tax deduction.",
    "========================================================================",
  ].join("\n");
}

export type ReportExportKind =
  | "invoice_register"
  | "audit_invoice_register"
  | "outstanding_payables"
  | "paid_invoices"
  | "overdue_invoices"
  | "vendor_summary"
  | "po_mismatch"
  | "duplicate_invoices"
  | "discrepancy_report"
  | "payment_history";

function buildCsvDocument(
  title: string,
  companyName: string,
  asOfDate: string,
  columns: string[],
  rows: Array<Array<string | number | null | undefined>>
): string {
  const headerLines = [
    `# ARTHNEX REPORT — ${sanitizeCommentValue(title)}`,
    `# Company: ${sanitizeCommentValue(companyName)} | As-Of Date: ${sanitizeCommentValue(asOfDate)}`,
  ];
  const body = [
    columns.map(escapeCsvCell).join(","),
    ...rows.map((r) => r.map(escapeCsvCell).join(",")),
  ];
  return formatCsvWithBom([...headerLines, ...body].join("\r\n"), true);
}

export function buildFinancialReportCsv(params: {
  kind: ReportExportKind;
  companyName: string;
  invoices: Invoice[];
  purchaseOrders?: PurchaseOrder[];
  vendors?: Vendor[];
  asOfDate: string;
}): string {
  const {
    kind,
    companyName,
    invoices,
    purchaseOrders = [],
    vendors = [],
    asOfDate,
  } = params;
  const activeInvoices = invoices.filter(isActiveFinancialInvoice);

  switch (kind) {
    case "invoice_register": {
      return buildCsvDocument(
        "INVOICE REGISTER",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "PO #",
          "Delivery Date",
          "Deadline",
          "Billed (INR)",
          "CGST (INR)",
          "SGST (INR)",
          "IGST (INR)",
          "Other Charges (INR)",
          "Round-Off (INR)",
          "Paid (INR)",
          "Outstanding (INR)",
          "Status",
          "PO Match",
          "Duplicate Flag",
        ],
        activeInvoices.map((inv) => {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          const asOfStatus = resolveHistoricalInvoiceStatus(inv, inv.payments, asOfDate);
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            inv.po_number ?? "",
            inv.delivery_date,
            inv.final_statutory_payment_deadline ?? "Pending Acceptance",
            Number(bal.totalAmount.toFixed(2)),
            inv.cgst_amount ?? "",
            inv.sgst_amount ?? "",
            inv.igst_amount ?? "",
            inv.other_charges ?? "",
            inv.round_off ?? "",
            Number(bal.confirmedPaid.toFixed(2)),
            Number(bal.outstandingAmount.toFixed(2)),
            asOfStatus,
            inv.po_match_status ?? "unmatched",
            getDuplicateDisplayLabel(inv.duplicate_status),
          ];
        })
      );
    }

    case "audit_invoice_register": {
      return buildCsvDocument(
        "FULL AUDIT INVOICE REGISTER (INCLUDING CONFIRMED DUPLICATES)",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "PO #",
          "Delivery Date",
          "Deadline",
          "Billed (INR)",
          "CGST (INR)",
          "SGST (INR)",
          "IGST (INR)",
          "Other Charges (INR)",
          "Round-Off (INR)",
          "Paid (INR)",
          "Historical Balance (INR)",
          "Eligible Outstanding (INR)",
          "Status",
          "PO Match",
          "Duplicate Status",
          "Active Payable",
        ],
        invoices.map((inv) => {
          const disp = computeInvoiceDisplayBalances(inv, inv.payments, asOfDate);
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            inv.po_number ?? "",
            inv.delivery_date,
            inv.final_statutory_payment_deadline ?? "Pending Acceptance",
            Number(disp.totalAmount.toFixed(2)),
            inv.cgst_amount ?? "",
            inv.sgst_amount ?? "",
            inv.igst_amount ?? "",
            inv.other_charges ?? "",
            inv.round_off ?? "",
            Number(disp.confirmedPaid.toFixed(2)),
            Number(disp.historicalBalance.toFixed(2)),
            Number(disp.eligibleOutstandingAmount.toFixed(2)),
            disp.historicalStatus,
            inv.po_match_status ?? "unmatched",
            getDuplicateDisplayLabel(inv.duplicate_status),
            disp.isConfirmedDuplicate
              ? "No"
              : disp.eligibleOutstandingAmount > 0 && disp.historicalStatus !== "Paid"
                ? "Yes"
                : "No",
          ];
        })
      );
    }

    case "outstanding_payables": {
      const open = activeInvoices.filter(
        (i) => computeInvoiceBalance(i, i.payments, asOfDate).outstandingAmount > 0
      );
      return buildCsvDocument(
        "OUTSTANDING PAYABLES",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Deadline",
          "Days Remaining",
          "Billed (INR)",
          "Paid (INR)",
          "Outstanding (INR)",
          "Status",
        ],
        open.map((inv) => {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          const asOfStatus = resolveHistoricalInvoiceStatus(inv, inv.payments, asOfDate);
          const days = inv.final_statutory_payment_deadline
            ? diffDaysIso(asOfDate, inv.final_statutory_payment_deadline)
            : null;
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            inv.final_statutory_payment_deadline ?? "Pending",
            days ?? "N/A",
            Number(bal.totalAmount.toFixed(2)),
            Number(bal.confirmedPaid.toFixed(2)),
            Number(bal.outstandingAmount.toFixed(2)),
            asOfStatus,
          ];
        })
      );
    }

    case "paid_invoices": {
      const paid = activeInvoices.filter(
        (i) => computeInvoiceBalance(i, i.payments, asOfDate).confirmedPaid > 0
      );
      return buildCsvDocument(
        "PAID & PARTIALLY SETTLED INVOICES",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Billed (INR)",
          "Confirmed Paid (INR)",
          "Remaining (INR)",
          "Paid Date",
          "Status",
        ],
        paid.map((inv) => {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          const asOfPaidDate = getAsOfPaidDate(inv, inv.payments, asOfDate);
          // DEF-05 / FIN-001: Keep "Paid Date" strictly typed as an as-of date (or empty for partial
          // settlements / "Date not recorded" when settled without a stored date).
          const paidDateLabel = bal.isFullyPaid
            ? (asOfPaidDate ?? "Date not recorded")
            : "";
          const paymentStatusLabel = bal.isFullyPaid ? "Paid" : "Partial";
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            Number(bal.totalAmount.toFixed(2)),
            Number(bal.confirmedPaid.toFixed(2)),
            Number(bal.outstandingAmount.toFixed(2)),
            paidDateLabel,
            paymentStatusLabel,
          ];
        })
      );
    }

    case "overdue_invoices": {
      const overdue = activeInvoices.filter((i) => isActiveOverdueInvoice(i, asOfDate));
      return buildCsvDocument(
        "OVERDUE INVOICES",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Deadline",
          "Days Overdue",
          "Outstanding (INR)",
          "MSE Eligible",
        ],
        overdue.map((inv) => {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          const daysOverdue = Math.abs(
            diffDaysIso(asOfDate, inv.final_statutory_payment_deadline!)
          );
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            inv.final_statutory_payment_deadline ?? "",
            daysOverdue,
            Number(bal.outstandingAmount.toFixed(2)),
            inv.vendor?.is_43bh_eligible ? "Yes" : "No",
          ];
        })
      );
    }

    case "vendor_summary": {
      const byVendor = new Map<
        string,
        {
          name: string;
          udyam: string;
          tier: string;
          count: number;
          duplicateCount: number;
          billed: number;
          paid: number;
          outstanding: number;
        }
      >();
      for (const v of vendors) {
        if (!byVendor.has(v.id)) {
          byVendor.set(v.id, {
            name: v.name,
            udyam: v.udyam_number ?? "None",
            tier: v.enterprise_tier ?? "Unknown",
            count: 0,
            duplicateCount: 0,
            billed: 0,
            paid: 0,
            outstanding: 0,
          });
        }
      }
      for (const inv of invoices) {
        const key = inv.vendor_id;
        const cur = byVendor.get(key) ?? {
          name: inv.vendor?.name ?? "Unknown",
          udyam: inv.vendor?.udyam_number ?? "None",
          tier: inv.vendor?.enterprise_tier ?? "Unknown",
          count: 0,
          duplicateCount: 0,
          billed: 0,
          paid: 0,
          outstanding: 0,
        };
        if (isActiveFinancialInvoice(inv)) {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          cur.count += 1;
          cur.billed += bal.totalAmount;
          cur.paid += bal.confirmedPaid;
          cur.outstanding += bal.outstandingAmount;
        } else {
          cur.duplicateCount += 1;
        }
        byVendor.set(key, cur);
      }
      return buildCsvDocument(
        "VENDOR-WISE PAYABLES SUMMARY",
        companyName,
        asOfDate,
        [
          "Vendor",
          "Udyam #",
          "Enterprise Tier",
          "Active Invoices",
          "Excluded Duplicates",
          "Total Billed (INR)",
          "Paid (INR)",
          "Outstanding (INR)",
        ],
        Array.from(byVendor.values()).map((v) => [
          v.name,
          v.udyam,
          v.tier,
          v.count,
          v.duplicateCount,
          Number(v.billed.toFixed(2)),
          Number(v.paid.toFixed(2)),
          Number(v.outstanding.toFixed(2)),
        ])
      );
    }

    case "po_mismatch": {
      const normPoNum = (value: string | null | undefined) =>
        (value ?? "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim();

      const findUnlinkedCrossVendorPo = (inv: Invoice): PurchaseOrder | null => {
        if (inv.po_id) return null;
        // L-04: Never misclassify when a valid scoped same-company same-vendor PO already exists
        if (findScopedPurchaseOrderForInvoice(inv, purchaseOrders)) return null;
        const norm = normPoNum(inv.po_number);
        if (!norm) return null;
        const invCompany = (inv.company_id ?? "").trim();
        if (!invCompany) return null;
        return (
          purchaseOrders.find(
            (p) =>
              p.company_id === invCompany &&
              normPoNum(p.po_number) === norm &&
              p.vendor_id !== inv.vendor_id
          ) ?? null
        );
      };

      const flagged = invoices.filter((i) => {
        if (
          i.po_match_status === "mismatch" ||
          i.po_match_status === "partial_mismatch"
        ) {
          return true;
        }
        if (i.po_id) {
          const rawPo = purchaseOrders.find((p) => p.id === i.po_id);
          if (rawPo && !isSameCompanyAndVendor(i, rawPo)) return true;
        }
        if (findUnlinkedCrossVendorPo(i)) return true;
        return false;
      });
      const activeBilledByPo = new Map<string, number>();
      for (const inv of activeInvoices) {
        if (!inv.po_id) continue;
        const poObj = purchaseOrders.find(
          (p) => p.id === inv.po_id && isSameCompanyAndVendor(inv, p)
        );
        if (!poObj) continue;
        activeBilledByPo.set(
          poObj.id,
          Math.round(((activeBilledByPo.get(poObj.id) ?? 0) + Number(inv.amount)) * 100) /
            100
        );
      }

      return buildCsvDocument(
        "PO MISMATCH REPORT",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Duplicate Status",
          "Linked PO #",
          "Vendor Match",
          "PO Amount (INR)",
          "Invoice Amount (INR)",
          "Total Active Billed on PO (INR)",
          "Variance (INR)",
          "Match Status",
        ],
        flagged.map((inv) => {
          const scopedPo = findScopedPurchaseOrderForInvoice(inv, purchaseOrders);
          const rawLinkedPo = inv.po_id
            ? (purchaseOrders.find((p) => p.id === inv.po_id) ?? null)
            : null;
          const isLinkedVendorMismatch = Boolean(
            rawLinkedPo && !isSameCompanyAndVendor(inv, rawLinkedPo)
          );
          const unlinkedCrossVendorPo = isLinkedVendorMismatch
            ? null
            : findUnlinkedCrossVendorPo(inv);
          const isUnlinkedCrossVendor = Boolean(unlinkedCrossVendorPo);
          const poAmt = scopedPo ? Number(scopedPo.total_amount) : 0;
          const activePoTotal = scopedPo ? activeBilledByPo.get(scopedPo.id) : undefined;
          // I4: Never fall back to a duplicate invoice's amount when zero active invoices exist on the PO
          const aggregateBilled =
            scopedPo && activePoTotal !== undefined ? activePoTotal : "";
          const variance =
            scopedPo && activePoTotal !== undefined ? activePoTotal - poAmt : "";
          const vendorMatchLabel = isLinkedVendorMismatch
            ? "VENDOR MISMATCH"
            : isUnlinkedCrossVendor
              ? "UNLINKED CROSS-VENDOR PO NUMBER"
              : scopedPo
                ? "Matched"
                : "Missing PO Evidence";
          return [
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            getDuplicateDisplayLabel(inv.duplicate_status),
            inv.po_number ??
              scopedPo?.po_number ??
              rawLinkedPo?.po_number ??
              unlinkedCrossVendorPo?.po_number ??
              "",
            vendorMatchLabel,
            scopedPo && !isUnlinkedCrossVendor ? Number(poAmt.toFixed(2)) : "",
            Number(inv.amount),
            scopedPo && !isUnlinkedCrossVendor && typeof aggregateBilled === "number"
              ? Number(aggregateBilled.toFixed(2))
              : "",
            scopedPo && !isUnlinkedCrossVendor && typeof variance === "number"
              ? Number(variance.toFixed(2))
              : "",
            isLinkedVendorMismatch || isUnlinkedCrossVendor
              ? "mismatch"
              : (inv.po_match_status ?? "unmatched"),
          ];
        })
      );
    }

    case "duplicate_invoices": {
      const flagged = invoices.filter(isInDuplicateReviewQueue);
      return buildCsvDocument(
        "DUPLICATE INVOICE REVIEW REPORT",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Amount (INR)",
          "Delivery Date",
          "Duplicate Status",
          "Duplicate Of UUID",
          "Document Hash",
        ],
        flagged.map((inv) => [
          inv.id,
          inv.invoice_number,
          inv.vendor?.name ?? "Unknown",
          Number(inv.amount),
          inv.delivery_date,
          getDuplicateDisplayLabel(inv.duplicate_status),
          inv.duplicate_of_invoice_id ?? "",
          inv.document_hash ?? "",
        ])
      );
    }

    case "discrepancy_report": {
      const rows: Array<Array<string | number | null | undefined>> = [];
      for (const inv of invoices) {
        for (const d of inv.discrepancies ?? []) {
          rows.push([
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            getDuplicateDisplayLabel(inv.duplicate_status),
            d.category,
            d.severity,
            d.title,
            d.expected_value ?? "",
            d.actual_value ?? "",
            d.status,
            d.explanation,
          ]);
        }
      }
      return buildCsvDocument(
        "INVOICE DISCREPANCY & ANOMALY REPORT",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Duplicate Status",
          "Category",
          "Severity",
          "Title",
          "Expected",
          "Actual",
          "Status",
          "Explanation",
        ],
        rows
      );
    }

    case "payment_history": {
      const rows: Array<Array<string | number | null | undefined>> = [];
      for (const inv of invoices) {
        for (const p of inv.payments ?? []) {
          rows.push([
            inv.id,
            inv.invoice_number,
            inv.vendor?.name ?? "Unknown",
            getDuplicateDisplayLabel(inv.duplicate_status),
            p.payment_date,
            Number(p.amount),
            p.payment_mode,
            p.reference_number ?? "",
            p.status,
            p.notes ?? "",
          ]);
        }
      }
      return buildCsvDocument(
        "PAYMENT HISTORY LEDGER",
        companyName,
        asOfDate,
        [
          "Invoice UUID",
          "Invoice #",
          "Vendor",
          "Duplicate Status",
          "Payment Date",
          "Amount (INR)",
          "Mode",
          "Reference #",
          "Status",
          "Notes",
        ],
        rows
      );
    }
  }
}

export function formatCsvWithBom(content: string, includeBom = true): string {
  return includeBom && !content.startsWith("\uFEFF") ? `\uFEFF${content}` : content;
}

export function triggerTextDownload(
  filename: string,
  content: string,
  mimeType: string,
  options?: { includeBom?: boolean }
): void {
  // Prepend UTF-8 BOM for CSV files by default so spreadsheet tools (e.g. Excel) render ₹ correctly (BUG-16).
  const isCsv = mimeType.toLowerCase().includes("csv");
  const payload = isCsv
    ? formatCsvWithBom(content, options?.includeBom ?? true)
    : content;
  const blob = new Blob([payload], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
