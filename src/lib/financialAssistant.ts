import { diffDaysIso, runLiquidityArbitrage } from "./arbitrage.ts";
import {
  detectProductTopic,
  formatProductKnowledgeSection,
} from "./arthnexProductKnowledge.ts";
import {
  getDuplicateDisplayLabel,
  isActiveFinancialInvoice,
  isConfirmedDuplicate,
  isInDuplicateReviewQueue,
} from "./invoicePolicy.ts";
import {
  computeInvoiceBalance,
  computePortfolioCashSummary,
  isActiveOverdueInvoice,
  resolveHistoricalInvoiceStatus,
} from "./paymentLedger.ts";
import type { Company, Invoice, PurchaseOrder, RbiBankRate } from "./types.ts";

export interface AssistantCitation {
  type: "invoice" | "purchase_order" | "vendor" | "statutory_rule";
  id?: string;
  label: string;
}

export interface AiEvidenceItem {
  evidenceId: string;
  ref: string;
  refType: "invoice" | "purchase_order" | "vendor" | "payment" | "statutory_rule";
  metricLabel: string;
  verifiedAmount?: number | null;
  status: string;
  asOfDate: string;
  method: string;
  source: string;
  assumptions?: string;
}

export interface AssistantStructuredFacts {
  asOfDate: string;
  companyName: string;
  totalInvoices: number;
  totalBilled: number;
  totalPaid: number;
  totalOutstanding: number;
  overdueCount: number;
  overdueAmount: number;
  disputedCount: number;
  poMismatchCount: number;
  duplicateFlaggedCount: number;
  openDiscrepancyCount: number;
  estimatedTaxShieldAtRisk: number;
  payNowCount: number;
  unfundedRiskCount: number;
}

export type CopilotIntent =
  | "greeting"
  | "small_talk"
  | "product_help"
  | "ambiguous"
  | "unsupported"
  | "invoice_lookup"
  | "invoice_comparison"
  | "vendor_lookup"
  | "vendor_summary"
  | "vendor_comparison"
  | "payment_history"
  | "po_mismatch"
  | "discrepancy"
  | "overdue"
  | "tax_shield"
  | "duplicate_review"
  | "dispute"
  | "portfolio";

export interface AssistantAnswerSection {
  intent: CopilotIntent;
  content: string;
}

export interface DeterministicAssistantResult {
  answer: string;
  facts: AssistantStructuredFacts;
  citations: AssistantCitation[];
  evidenceItems: AiEvidenceItem[];
  suggestedQuestions: string[];
  skipLlm: boolean;
  intent: CopilotIntent;
  primaryIntent: CopilotIntent;
  matchedIntents: CopilotIntent[];
  isMultiIntent: boolean;
  answerSections: AssistantAnswerSection[];
}

const DEFAULT_SUGGESTED_QUESTIONS = [
  "Which invoice should I pay first and why?",
  "Show all PO mismatches and open discrepancies",
  "How much is confirmed paid vs total outstanding?",
  "Are there any overdue bills, disputes, or duplicates?",
];

const GREETING_ONLY_REGEX =
  /^(?:hi+|hello+|hey+|hlo|namaste|good\s+(?:morning|afternoon|evening|day)|howdy|sup|greetings|yo|thanks?(?:\s+you|\s+a\s+lot)?|thank\s+you(?:\s+so\s+much)?|bye|goodbye|see\s+you|who\s+are\s+you|what\s+can\s+you\s+do|help(?:\s+me)?|how\s+can\s+you\s+help(?:\s+me)?)[!.?\s]*$/i;

const SMALL_TALK_REGEX =
  /^(?:how\s+(?:are|r)\s+(?:you|u)(?:\s+doing|\s+today)?|how'?s\s+it\s+going|what'?s\s+up|kya\s+haal(?:\s+hai)?|kaise\s+ho|ok(?:ay)?|got\s+it|alright|sure|cool|great|nice|awesome|perfect|understood|sounds\s+good|fine|good\s+job|well\s+done)[!.?\s]*$/i;

const FINANCIAL_DOMAIN_SIGNAL_REGEX =
  /\b(?:invoice|inv|bill|bills|payable|paid|unpaid|payment|payments|outstanding|overdue|owe|owes|owed|status|vendor|vendors|supplier|suppliers|msme|udyam|po\b|purchase\s+order|mismatch|3-way|three-way|discrepanc|variance|duplicate|double\s+bill|dispute|objection|defect|tax|43b|37\(2\)|deduction|deduct|shield|budget|cash|fund|portfolio|summary|overview|report|total|balance|deadline|cutoff|interest|penalt|rbi|compliance|msme-1|gst|tds|due|dues|priority|urgent|pay\s+first|risk|ledger|compare|exposure|settled|audit|who\s+owes|how\s+many|largest|biggest|highest|top\s+\d|saving|savings|money|fy\s*\d{2,4})\b/i;

const WRITE_ACTION_REQUEST_REGEX =
  /\b(?:pay\s+this|transfer\s+(?:money|funds|₹|\d)|send\s+(?:an?\s+)?email|delete\s+(?:the\s+)?(?:invoice|vendor|po|record)|drop\s+table|update\s+(?:the\s+)?(?:database|status|invoice)|mark\s+(?:all|this|inv|it).*(?:paid|resolved|deleted)|execute\s+sql|run\s+sql|approve\s+payment|initiate\s+neft|initiate\s+rtgs|file\s+msme-1\s+now|submit\s+tax\s+return)\b/i;

const OFF_TOPIC_REGEX =
  /\b(?:weather|temperature\s+in|forecast|recipe|cook|cricket|football|soccer|ipl|movie|film|song|poem|joke|story|python\s+script|javascript\s+code|write\s+code|bitcoin|crypto|ethereum|stock\s+price|nifty\s+prediction|sensex\s+tip|translate\s+this|horoscope|capital\s+of)\b/i;

const AMBIGUOUS_ONLY_REGEX =
  /^(?:what\s+about\s+(?:it|that|this|them)|explain(?:\s+(?:it|this|more))?|details?|more(?:\s+details)?|why|how|tell\s+me\s+more|check(?:\s+it)?|show(?:\s+more)?|update|anything\s+else|and\??|\?+)[!.?\s]*$/i;

function buildEvidenceItems(params: {
  company: Company;
  activeInvoices: Invoice[];
  duplicateInvoices: Invoice[];
  purchaseOrders: PurchaseOrder[];
  arbitrage: ReturnType<typeof runLiquidityArbitrage>;
  asOfDate: string;
  matchedInvoices: Invoice[];
  matchedVendors: Array<{ vendorId: string; name: string }>;
  primaryIntent: CopilotIntent;
}): AiEvidenceItem[] {
  const {
    company,
    activeInvoices,
    duplicateInvoices,
    purchaseOrders,
    arbitrage,
    asOfDate,
    matchedInvoices,
    matchedVendors,
    primaryIntent,
  } = params;

  const items: AiEvidenceItem[] = [];
  const vendorIds = new Set(matchedVendors.map((v) => v.vendorId));
  const pool =
    matchedInvoices.length > 0
      ? matchedInvoices
      : vendorIds.size > 0
        ? [
            ...activeInvoices.filter((i) => vendorIds.has(i.vendor_id)),
            ...duplicateInvoices.filter((i) => vendorIds.has(i.vendor_id)),
          ]
        : primaryIntent === "duplicate_review"
          ? duplicateInvoices
          : activeInvoices;

  let idx = 1;
  for (const inv of pool.slice(0, 8)) {
    const isDup = isConfirmedDuplicate(inv);
    const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
    const alloc = arbitrage.allocations[inv.id];
    const asOfStatus = isDup
      ? "Confirmed Duplicate (Excluded)"
      : resolveHistoricalInvoiceStatus(inv, inv.payments, asOfDate);

    items.push({
      evidenceId: `EV-${idx++}`,
      ref: inv.invoice_number,
      refType: "invoice",
      metricLabel: isDup
        ? "Audit exclusion status"
        : alloc?.category
          ? `Outstanding (${alloc.category})`
          : "Outstanding balance",
      verifiedAmount: isDup ? 0 : bal.outstandingAmount,
      status: asOfStatus,
      asOfDate,
      method: isDup
        ? "Duplicate exclusion policy (₹0 active payable)"
        : `Principal ₹${Math.round(bal.totalAmount).toLocaleString("en-IN")} − Confirmed Paid ₹${Math.round(bal.confirmedPaid).toLocaleString("en-IN")}`,
      source: `invoices + invoice_payments${inv.po_number ? ` + ${inv.po_number}` : ""}`,
      assumptions:
        !isDup && inv.vendor?.is_43bh_eligible
          ? `Tax shield estimate: ₹${Math.round(alloc?.estimatedTaxImpact ?? 0).toLocaleString("en-IN")} at ${company.tax_slab_rate}%`
          : undefined,
    });
  }

  if (primaryIntent === "po_mismatch" && purchaseOrders.length > 0) {
    for (const po of purchaseOrders.slice(0, 3)) {
      items.push({
        evidenceId: `EV-${idx++}`,
        ref: po.po_number,
        refType: "purchase_order",
        metricLabel: "PO Authorized Total",
        verifiedAmount: Number(po.total_amount),
        status: po.status,
        asOfDate,
        method: "3-way PO line-item reconciliation",
        source: "purchase_orders + po_line_items",
      });
    }
  }

  const regimeLabel =
    company.tax_regime === "ITA_1961_43BH"
      ? "Income-tax Act 1961 Sec. 43B(h)"
      : "Income-tax Act 2025 Sec. 37(2)(g)";
  items.push({
    evidenceId: `EV-${idx}`,
    ref: regimeLabel,
    refType: "statutory_rule",
    metricLabel: "MSMED Act Sec. 15/16 deadline rule",
    verifiedAmount: null,
    status: "Active Regime",
    asOfDate,
    method: `Budget ₹${Math.round(Number(company.available_cash_budget ?? 0)).toLocaleString("en-IN")} | Tax slab ${company.tax_slab_rate}%`,
    source: "company policy settings + rbi_bank_rates",
    assumptions:
      "Advisory analytics only — verify filings with your CA before submission.",
  });

  return items;
}

function fmtInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

function normalizeToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function escapeRegexLiteral(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchedInvoicesInQuestion(qLower: string, invoices: Invoice[]): Invoice[] {
  return invoices.filter((inv) => {
    const invNum = inv.invoice_number.trim().toLowerCase();
    if (!invNum || invNum.length < 3) return false;
    // M-8: Strict token boundaries prevent substring collisions (e.g. "INV-1" matching "INV-100")
    const exactBoundary = new RegExp(
      `(?:^|[^a-z0-9])${escapeRegexLiteral(invNum)}(?:$|[^a-z0-9])`,
      "i"
    );
    if (exactBoundary.test(qLower)) return true;
    const normInv = normalizeToken(invNum);
    const normQ = normalizeToken(qLower);
    return normInv.length >= 4 && ` ${normQ} `.includes(` ${normInv} `);
  });
}

const GENERIC_VENDOR_STOPWORDS = new Set([
  "pvt",
  "ltd",
  "limited",
  "private",
  "inc",
  "llp",
  "co",
  "company",
  "corp",
  "tools",
  "works",
  "industries",
  "industrial",
  "precision",
  "india",
  "services",
  "solutions",
]);

function findMatchedVendorsInQuestion(
  qLower: string,
  invoices: Invoice[]
): Array<{ vendorId: string; name: string }> {
  const uniqueVendors = new Map<string, string>();
  for (const inv of invoices) {
    if (inv.vendor?.id && inv.vendor.name) {
      uniqueVendors.set(inv.vendor.id, inv.vendor.name);
    }
  }
  const exact: Array<{ vendorId: string; name: string }> = [];
  for (const [vendorId, name] of uniqueVendors.entries()) {
    const normName = normalizeToken(name);
    if (normName && normalizeToken(qLower).includes(normName)) {
      exact.push({ vendorId, name });
    }
  }
  if (exact.length > 0) return exact;

  // Match unique distinctive token (len >= 4) when full vendor name isn't typed
  const tokenHits = new Map<string, Array<{ vendorId: string; name: string }>>();
  for (const [vendorId, name] of uniqueVendors.entries()) {
    for (const tok of normalizeToken(name).split(" ")) {
      if (tok.length < 4 || GENERIC_VENDOR_STOPWORDS.has(tok)) continue;
      const arr = tokenHits.get(tok) ?? [];
      arr.push({ vendorId, name });
      tokenHits.set(tok, arr);
    }
  }
  const qNorm = ` ${normalizeToken(qLower)} `;
  const found = new Map<string, { vendorId: string; name: string }>();
  for (const [tok, owners] of tokenHits.entries()) {
    if (owners.length === 1 && qNorm.includes(` ${tok} `)) {
      found.set(owners[0].vendorId, owners[0]);
    }
  }
  return Array.from(found.values());
}

/**
 * Builds strictly separated, deterministic fact groups for LLM grounding (Phase 6).
 * Confirmed duplicates never enter active_invoices, vendor_summaries, or tax_allocations.
 */
export function buildStructuredCopilotContext(params: {
  company: Company;
  invoices: Invoice[];
  purchaseOrders: PurchaseOrder[];
  rbiRates: RbiBankRate[];
  asOfDate: string;
}) {
  const { company, invoices, purchaseOrders, rbiRates, asOfDate } = params;
  const activeInvoices = invoices.filter(isActiveFinancialInvoice);
  const duplicateInvoices = invoices.filter(isConfirmedDuplicate);
  const portfolio = computePortfolioCashSummary({ invoices: activeInvoices, asOfDate });
  const arbitrage = runLiquidityArbitrage({
    invoices,
    availableCashBudget: Number(company.available_cash_budget ?? 0),
    taxRegime: company.tax_regime,
    taxSlabRate: Number(company.tax_slab_rate ?? 25.168),
    rbiRates,
    rbiOverrideRate: company.rbi_bank_rate_override,
    asOfDate,
  });

  const vendorTotals = new Map<
    string,
    {
      vendor_id: string;
      vendor_name: string;
      invoice_count: number;
      billed: number;
      paid: number;
      outstanding: number;
    }
  >();
  for (const inv of activeInvoices) {
    const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
    const key = inv.vendor_id;
    const cur = vendorTotals.get(key) ?? {
      vendor_id: key,
      vendor_name: inv.vendor?.name ?? "Unknown",
      invoice_count: 0,
      billed: 0,
      paid: 0,
      outstanding: 0,
    };
    cur.invoice_count += 1;
    cur.billed += bal.totalAmount;
    cur.paid += bal.confirmedPaid;
    cur.outstanding += bal.outstandingAmount;
    vendorTotals.set(key, cur);
  }

  return {
    activeInvoices,
    duplicateInvoices,
    portfolio,
    arbitrage,
    vendorSummaries: Array.from(vendorTotals.values()),
    purchaseOrders,
  };
}

export function answerFinancialQuestionDeterministic(params: {
  question: string;
  company: Company;
  invoices: Invoice[];
  purchaseOrders: PurchaseOrder[];
  rbiRates: RbiBankRate[];
  asOfDate: string;
}): DeterministicAssistantResult {
  const { question, company, invoices, purchaseOrders, rbiRates, asOfDate } = params;
  const q = question.toLowerCase();

  const ctx = buildStructuredCopilotContext({
    company,
    invoices,
    purchaseOrders,
    rbiRates,
    asOfDate,
  });
  const { activeInvoices, portfolio, arbitrage, vendorSummaries } = ctx;

  const disputedInvoices = activeInvoices.filter((i) => i.status === "Disputed");
  const poMismatches = activeInvoices.filter(
    (i) => i.po_match_status === "mismatch" || i.po_match_status === "partial_mismatch"
  );
  const duplicates = invoices.filter(isInDuplicateReviewQueue);
  const openDiscrepancies = activeInvoices.flatMap((i) =>
    (i.discrepancies ?? [])
      .filter((d) => d.status === "open")
      .map((d) => ({ invoice: i, discrepancy: d }))
  );

  const payNowList = activeInvoices.filter(
    (i) => arbitrage.allocations[i.id]?.category === "Pay Now"
  );
  const unfundedList = activeInvoices.filter(
    (i) => arbitrage.allocations[i.id]?.category === "Unfunded Risk"
  );

  const facts: AssistantStructuredFacts = {
    asOfDate,
    companyName: company.name,
    totalInvoices: activeInvoices.length,
    totalBilled: portfolio.totalBilled,
    totalPaid: portfolio.totalConfirmedPaid,
    totalOutstanding: portfolio.totalOutstanding,
    overdueCount: portfolio.overdueCount,
    overdueAmount: portfolio.overdueAmount,
    disputedCount: disputedInvoices.length,
    poMismatchCount: poMismatches.length,
    duplicateFlaggedCount: duplicates.length,
    openDiscrepancyCount: openDiscrepancies.length,
    estimatedTaxShieldAtRisk: arbitrage.unfundedTaxExposure,
    payNowCount: payNowList.length,
    unfundedRiskCount: unfundedList.length,
  };

  const citations: AssistantCitation[] = [];
  const answerSections: AssistantAnswerSection[] = [];
  const seenIntents = new Set<CopilotIntent>();
  const addSection = (intent: CopilotIntent, content: string) => {
    if (seenIntents.has(intent)) return;
    seenIntents.add(intent);
    answerSections.push({ intent, content });
  };

  const matchedInvoices = findMatchedInvoicesInQuestion(q, invoices);
  const matchedVendors = findMatchedVendorsInQuestion(q, invoices);
  const hasEntityScope = matchedInvoices.length > 0 || matchedVendors.length > 0;
  const scopedVendorIds = new Set(matchedVendors.map((v) => v.vendorId));

  const trimmedQuestion = question.trim();
  const hasFinancialSignal =
    hasEntityScope || FINANCIAL_DOMAIN_SIGNAL_REGEX.test(trimmedQuestion);
  const isPureGreeting = !hasEntityScope && GREETING_ONLY_REGEX.test(trimmedQuestion);
  const isSmallTalk = !hasEntityScope && SMALL_TALK_REGEX.test(trimmedQuestion);
  const detectedProductTopic = !hasEntityScope
    ? detectProductTopic(trimmedQuestion)
    : null;
  const isThanks = /\b(?:thanks?|thank\s+you)\b/i.test(trimmedQuestion);
  const isGoodbye = /\b(?:bye|goodbye|see\s+you)\b/i.test(trimmedQuestion);
  const isWriteAction = WRITE_ACTION_REQUEST_REGEX.test(trimmedQuestion);
  const isOffTopic =
    !hasFinancialSignal && !detectedProductTopic && OFF_TOPIC_REGEX.test(trimmedQuestion);
  const isAmbiguousOnly =
    !hasFinancialSignal &&
    !detectedProductTopic &&
    !isSmallTalk &&
    AMBIGUOUS_ONLY_REGEX.test(trimmedQuestion);

  if (isSmallTalk) {
    const isHowAreYou =
      /\b(?:how\s+(?:are|r)\s+(?:you|u)|how'?s\s+it\s+going|what'?s\s+up|kya\s+haal|kaise\s+ho)\b/i.test(
        trimmedQuestion
      );
    const smallTalkAnswer = isHowAreYou
      ? `I'm doing great and ready to help with **${company.name}**! You can ask about payment priorities, overdue invoices, PO mismatches, Hinglish questions like *"kaunsa bill pehle pay karu?"*, or how **ArthaNex** works.`
      : `Got it! Whenever you're ready, ask anything about **${company.name}** invoices, vendors, POs, tax-shield optimization, or how **ArthaNex** works.`;
    return {
      answer: smallTalkAnswer,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "small_talk",
      primaryIntent: "small_talk",
      matchedIntents: ["small_talk"],
      isMultiIntent: false,
      answerSections: [{ intent: "small_talk", content: smallTalkAnswer }],
    };
  }

  if (detectedProductTopic) {
    const productAnswer = formatProductKnowledgeSection(detectedProductTopic);
    return {
      answer: productAnswer,
      facts,
      citations: [
        { type: "statutory_rule", label: `ArthaNex Docs (${detectedProductTopic})` },
      ],
      evidenceItems: [
        {
          evidenceId: "DOC-1",
          ref: `ArthaNex Docs (${detectedProductTopic})`,
          refType: "statutory_rule",
          metricLabel: "Verified Platform Documentation",
          verifiedAmount: null,
          status: "Verified Docs",
          asOfDate,
          method: "Curated ArthaNex product knowledge",
          source: "arthnexProductKnowledge.ts",
        },
      ],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS.slice(0, 3),
      skipLlm: true,
      intent: "product_help",
      primaryIntent: "product_help",
      matchedIntents: ["product_help"],
      isMultiIntent: false,
      answerSections: [{ intent: "product_help", content: productAnswer }],
    };
  }

  if (isPureGreeting) {
    const greetingAnswer = isThanks
      ? `You're welcome! Ask anytime about **${company.name}** invoices, overdue dues, PO mismatches, or Sec. 15/43B(h) tax impact.`
      : isGoodbye
        ? `Goodbye! Your **${company.name}** ledger stays ready whenever you want to review invoices, cash priorities, or MSME compliance.`
        : `Hi! I'm **ArthaNex Financial Copilot**, scoped to **${company.name}** (as of **${asOfDate}**).\n\n` +
          `I can help you with:\n` +
          `- **Payment priorities & tax shield** (Sec. 43B(h) / Sec. 37(2)(g))\n` +
          `- **Overdue invoices & statutory 45-day deadlines**\n` +
          `- **PO mismatches, open discrepancies & duplicates**\n` +
          `- **Vendor balances, payment history & dispute status**\n\n` +
          `Try one of the quick questions below, or mention an invoice or vendor name.`;

    return {
      answer: greetingAnswer,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "greeting",
      primaryIntent: "greeting",
      matchedIntents: ["greeting"],
      isMultiIntent: false,
      answerSections: [{ intent: "greeting", content: greetingAnswer }],
    };
  }

  if (isWriteAction) {
    const actionMsg =
      `I can analyze your **${company.name}** ledger in **read-only mode**, but I cannot execute payments, modify or delete records, run SQL, or send emails directly.\n\n` +
      `To act on a recommendation, use the **Invoices**, **Purchase Orders**, or **Tax Optimizer** controls in the dashboard (where confirmations and RLS checks apply).`;
    return {
      answer: actionMsg,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "unsupported",
      primaryIntent: "unsupported",
      matchedIntents: ["unsupported"],
      isMultiIntent: false,
      answerSections: [{ intent: "unsupported", content: actionMsg }],
    };
  }

  if (isOffTopic) {
    const offTopicMsg =
      `That falls outside **ArthaNex Financial Copilot's** scope. I only answer questions grounded in your **${company.name}** MSME ledger, invoices, POs, payments, and statutory compliance rules (as of ${asOfDate}).\n\n` +
      `Try asking one of the workspace questions below instead.`;
    return {
      answer: offTopicMsg,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "unsupported",
      primaryIntent: "unsupported",
      matchedIntents: ["unsupported"],
      isMultiIntent: false,
      answerSections: [{ intent: "unsupported", content: offTopicMsg }],
    };
  }

  if (isAmbiguousOnly) {
    const clarifyMsg =
      `Could you clarify which **invoice, vendor, or metric** in **${company.name}** you want me to check?\n\n` +
      `For example, specify an invoice number, a vendor name, or pick one of the focused questions below.`;
    return {
      answer: clarifyMsg,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "ambiguous",
      primaryIntent: "ambiguous",
      matchedIntents: ["ambiguous"],
      isMultiIntent: false,
      answerSections: [{ intent: "ambiguous", content: clarifyMsg }],
    };
  }

  // H-7: Scope every intent check to explicitly named entities so multi-intent
  // queries emit all requested sections without losing named entity context.
  const scopedInvoices =
    matchedInvoices.length > 0
      ? matchedInvoices
      : matchedVendors.length > 0
        ? invoices.filter((i) => scopedVendorIds.has(i.vendor_id))
        : invoices;
  const scopedActive = scopedInvoices.filter(isActiveFinancialInvoice);
  const scopedOverdue = scopedActive.filter((inv) =>
    isActiveOverdueInvoice(inv, asOfDate)
  );
  const scopedDisputed = scopedActive.filter((i) => i.status === "Disputed");
  const scopedPoMismatches = scopedActive.filter(
    (i) => i.po_match_status === "mismatch" || i.po_match_status === "partial_mismatch"
  );
  const scopedDuplicates = scopedInvoices.filter(isInDuplicateReviewQueue);
  const scopedOpenDiscrepancies = scopedActive.flatMap((i) =>
    (i.discrepancies ?? [])
      .filter((d) => d.status === "open")
      .map((d) => ({ invoice: i, discrepancy: d }))
  );
  const scopedPayNow = scopedActive.filter(
    (i) => arbitrage.allocations[i.id]?.category === "Pay Now"
  );
  const scopedUnfunded = scopedActive.filter(
    (i) => arbitrage.allocations[i.id]?.category === "Unfunded Risk"
  );
  const scopedVendorSummaries =
    matchedVendors.length > 0
      ? vendorSummaries.filter((v) => scopedVendorIds.has(v.vendor_id))
      : vendorSummaries;

  const asksCompare =
    /\bcompare|comparison|versus|\bvs\.?\b|difference\s+between\b/i.test(q);
  const asksPayments =
    /\bpayment(?:s)?\s+(?:for|on|history)|paid\s+on|payment\s+ledger|receipts?\b/i.test(
      q
    );
  const asksTaxShield =
    /\btax\s+shield|tax\s+impact|43b|37\(2\)|deduction|tax\s+sav/i.test(q);
  const asksPoMismatch = /\bpo\b|purchase\s*order|mismatch|3-way|three-way/i.test(q);
  const asksDiscrepancy = /\bdiscrepanc|anomal|math\s+error|variance|finding/i.test(q);
  const asksDuplicate = /\bduplicate|double\s+bill|repeat\s+invoice/i.test(q);
  const asksDispute = /\bdisput|objection|defect|paused/i.test(q);
  const asksOverdue = /\boverdue|past\s+due|late|missed\s+deadline|days\s+overdue/i.test(
    q
  );
  const asksPayPriority =
    /\bpay\s*first|priority|urgent|deadline|risk|msme|interest/i.test(q);
  const asksVendorSummary =
    /\bbilled.*paid|paid.*outstanding|vendor\s+summary|exposure\b/i.test(q);
  const asksPortfolio =
    /\btotal\s+(?:active|billed|paid|outstanding|portfolio)|portfolio|cash\s+summary|overall\b/i.test(
      q
    );

  // 1. Invoice comparison (2+ invoices explicitly named)
  if (asksCompare && matchedInvoices.length >= 2) {
    const lines = matchedInvoices.slice(0, 4).map((inv) => {
      const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
      const alloc = arbitrage.allocations[inv.id];
      const dupLabel = isConfirmedDuplicate(inv)
        ? " [CONFIRMED DUPLICATE — excluded from active payables]"
        : "";
      citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
      return (
        `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"})${dupLabel}: ` +
        `Billed ${fmtInr(bal.totalAmount)}, Confirmed Paid ${fmtInr(bal.confirmedPaid)}, ` +
        `Eligible Outstanding ${isConfirmedDuplicate(inv) ? "₹0" : fmtInr(bal.outstandingAmount)}, ` +
        `Due ${inv.final_statutory_payment_deadline ?? "Pending"}, Optimizer: **${alloc?.category ?? inv.status}**`
      );
    });
    addSection(
      "invoice_comparison",
      `**Invoice Comparison (${asOfDate}):**\n${lines.join("\n")}`
    );
  } else if (asksCompare && (/vendor|supplier/i.test(q) || matchedVendors.length >= 2)) {
    const pool =
      matchedVendors.length >= 2
        ? scopedVendorSummaries
        : [...vendorSummaries].sort((a, b) => b.outstanding - a.outstanding).slice(0, 5);
    if (pool.length === 0) {
      addSection(
        "vendor_comparison",
        "**Vendor Comparison:** No active vendor balances are available."
      );
    } else {
      const lines = pool.map((v) => {
        citations.push({ type: "vendor", id: v.vendor_id, label: v.vendor_name });
        return `- **${v.vendor_name}** (${v.invoice_count} active): Billed ${fmtInr(v.billed)} | Paid ${fmtInr(v.paid)} | Outstanding **${fmtInr(v.outstanding)}**`;
      });
      addSection(
        "vendor_comparison",
        `**Vendor Exposure Comparison (${asOfDate}):**\n${lines.join("\n")}`
      );
    }
  }

  // 2. Targeted entity lookup (skip invoice_lookup for duplicate-review queries!)
  if (
    matchedInvoices.length >= 1 &&
    !asksDuplicate &&
    !(asksCompare && matchedInvoices.length >= 2)
  ) {
    const blocks: string[] = [];
    for (const inv of matchedInvoices.slice(0, 3)) {
      const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
      const alloc = arbitrage.allocations[inv.id];
      citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
      if (isConfirmedDuplicate(inv)) {
        blocks.push(
          `**Invoice ${inv.invoice_number} (${inv.vendor?.name ?? "Unknown"}):**\n` +
            `- Audit Status: **CONFIRMED DUPLICATE** (excluded from active payable & tax totals)\n` +
            `- Eligible Active Outstanding: **₹0**\n` +
            `- Historical Principal: ${fmtInr(bal.totalAmount)} | Historical Confirmed Paid: ${fmtInr(bal.confirmedPaid)} | Historical Balance: ${fmtInr(bal.outstandingAmount)}`
        );
      } else {
        const asOfStatus = resolveHistoricalInvoiceStatus(inv, inv.payments, asOfDate);
        blocks.push(
          `**Invoice ${inv.invoice_number} (${inv.vendor?.name ?? "Unknown"}):**\n` +
            `- Billed Principal: **${fmtInr(bal.totalAmount)}**\n` +
            `- Confirmed Paid: **${fmtInr(bal.confirmedPaid)}**\n` +
            `- Outstanding Amount: **${fmtInr(bal.outstandingAmount)}**\n` +
            `- Status: **${asOfStatus}** | Statutory Deadline: ${inv.final_statutory_payment_deadline ?? "Pending Acceptance"}\n` +
            `- Tax Shield Impact: **${fmtInr(alloc?.estimatedTaxImpact ?? 0)}** | Category: **${alloc?.category ?? asOfStatus}**`
        );
      }
    }
    addSection("invoice_lookup", blocks.join("\n\n"));
  } else if (
    matchedVendors.length > 0 &&
    matchedInvoices.length === 0 &&
    !asksCompare &&
    !asksVendorSummary
  ) {
    const hasSpecificSubIntent =
      asksPayments ||
      asksTaxShield ||
      asksPoMismatch ||
      asksDiscrepancy ||
      asksDuplicate ||
      asksDispute ||
      asksOverdue;
    if (!hasSpecificSubIntent) {
      const blocks: string[] = [];
      for (const mv of matchedVendors.slice(0, 2)) {
        const vSum = vendorSummaries.find((v) => v.vendor_id === mv.vendorId);
        const vInvoices = activeInvoices.filter((i) => i.vendor_id === mv.vendorId);
        citations.push({ type: "vendor", id: mv.vendorId, label: mv.name });
        if (!vSum || vInvoices.length === 0) {
          blocks.push(
            `**Vendor ${mv.name}:** No active non-duplicate invoices found in this workspace.`
          );
          continue;
        }
        const invLines = vInvoices.slice(0, 8).map((inv) => {
          const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
          const asOfStatus = resolveHistoricalInvoiceStatus(inv, inv.payments, asOfDate);
          citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
          return `- **${inv.invoice_number}**: Billed ${fmtInr(bal.totalAmount)}, Paid ${fmtInr(bal.confirmedPaid)}, Outstanding **${fmtInr(bal.outstandingAmount)}** (${asOfStatus}, Due ${inv.final_statutory_payment_deadline ?? "Pending"})`;
        });
        blocks.push(
          `**${mv.name} — Active Summary:**\n` +
            `- Active Invoices: **${vSum.invoice_count}** | Total Billed: **${fmtInr(vSum.billed)}** | Paid: **${fmtInr(vSum.paid)}** | Outstanding: **${fmtInr(vSum.outstanding)}**\n` +
            invLines.join("\n")
        );
      }
      addSection("vendor_lookup", blocks.join("\n\n"));
    }
  }

  // 3. Entity-scoped secondary intents (evaluated independently for multi-intent queries)
  if (asksVendorSummary) {
    if (scopedVendorSummaries.length === 0) {
      addSection(
        "vendor_summary",
        "**Vendor Summary:** No active vendors with non-duplicate invoices found for this query."
      );
    } else {
      const sorted = [...scopedVendorSummaries].sort(
        (a, b) => b.outstanding - a.outstanding
      );
      const lines = sorted.slice(0, 8).map((v) => {
        citations.push({ type: "vendor", id: v.vendor_id, label: v.vendor_name });
        return `- **${v.vendor_name}** (${v.invoice_count} active): Billed ${fmtInr(v.billed)} | Paid ${fmtInr(v.paid)} | Outstanding **${fmtInr(v.outstanding)}**`;
      });
      addSection(
        "vendor_summary",
        `**Vendor Summary (Showing ${Math.min(8, sorted.length)} of ${sorted.length}):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksPayments) {
    const paymentSource = matchedInvoices.length > 0 ? scopedInvoices : scopedActive;
    const allPayments = paymentSource.flatMap((inv) =>
      (inv.payments ?? []).map((p) => ({ inv, p }))
    );
    if (matchedInvoices.length > 0) {
      const blocks: string[] = [];
      for (const inv of matchedInvoices.slice(0, 3)) {
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        const payments = inv.payments ?? [];
        if (payments.length === 0) {
          blocks.push(
            `**Payment History for ${inv.invoice_number}:** No payment records found for this invoice.`
          );
        } else {
          const lines = payments.map(
            (p) =>
              `- ${p.payment_date}: ${fmtInr(Number(p.amount))} via ${p.payment_mode} (Ref: ${p.reference_number ?? "N/A"}) — **${p.status}**`
          );
          const bal = computeInvoiceBalance(inv, payments, asOfDate);
          blocks.push(
            `**Payment History for ${inv.invoice_number}** (${isConfirmedDuplicate(inv) ? "CONFIRMED DUPLICATE — historical audit only" : `Remaining: ${fmtInr(bal.outstandingAmount)}`}):\n${lines.join("\n")}`
          );
        }
      }
      addSection("payment_history", blocks.join("\n\n"));
    } else if (allPayments.length === 0) {
      addSection(
        "payment_history",
        hasEntityScope
          ? `**Payment History (${matchedVendors.map((v) => v.name).join(", ")}):** No payment records found.`
          : "**Payment History:** No payment records found in this workspace."
      );
    } else {
      const sorted = [...allPayments].sort((a, b) =>
        b.p.payment_date.localeCompare(a.p.payment_date)
      );
      const lines = sorted.slice(0, 8).map(({ inv, p }) => {
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        return `- ${p.payment_date} **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): ${fmtInr(Number(p.amount))} via ${p.payment_mode} (Ref: ${p.reference_number ?? "N/A"}) — **${p.status}**`;
      });
      addSection(
        "payment_history",
        `**Payment History (Showing ${Math.min(8, sorted.length)} of ${sorted.length}):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksTaxShield) {
    const eligible = scopedActive.filter((i) => i.vendor?.is_43bh_eligible);
    if (eligible.length === 0) {
      addSection(
        "tax_shield",
        hasEntityScope
          ? "**Tax Shield Breakdown:** No eligible MSME invoices match the requested entity."
          : "**Tax Shield Breakdown:** No eligible MSME invoices found."
      );
    } else {
      const lines = eligible.slice(0, 8).map((inv) => {
        const alloc = arbitrage.allocations[inv.id];
        const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        return `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): Outstanding ${fmtInr(bal.outstandingAmount)} | Tax Shield Impact **${fmtInr(alloc?.estimatedTaxImpact ?? 0)}** | Category: **${alloc?.category ?? inv.status}**`;
      });
      addSection(
        "tax_shield",
        `**Tax Shield per Eligible MSME Invoice (Showing ${Math.min(8, eligible.length)} of ${eligible.length}):**\n${lines.join("\n")}`
      );
    }
  }

  if (
    asksOverdue ||
    (asksPayPriority &&
      !asksPoMismatch &&
      !asksDiscrepancy &&
      !asksDuplicate &&
      !asksTaxShield)
  ) {
    const oIntent: CopilotIntent = asksOverdue ? "overdue" : "tax_shield";
    const targetList = asksOverdue
      ? scopedOverdue
      : [...scopedPayNow, ...scopedUnfunded, ...scopedOverdue].filter(
          (v, idx, arr) => arr.findIndex((x) => x.id === v.id) === idx
        );
    if (targetList.length === 0) {
      addSection(
        oIntent,
        asksOverdue
          ? `**Overdue Invoices (${asOfDate}):** Zero matching active invoices are currently overdue.`
          : "**Priority Payables:** No urgent MSME invoices require immediate settlement."
      );
    } else {
      const lines = targetList.slice(0, 6).map((inv) => {
        const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
        const alloc = arbitrage.allocations[inv.id];
        const daysPast = inv.final_statutory_payment_deadline
          ? Math.max(0, -diffDaysIso(asOfDate, inv.final_statutory_payment_deadline))
          : null;
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        return `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): Outstanding ${fmtInr(bal.outstandingAmount)}, Deadline ${inv.final_statutory_payment_deadline ?? "Pending"}${asksOverdue && daysPast !== null ? ` (**${daysPast}d overdue**)` : ""}, Category: **${alloc?.category ?? inv.status}**`;
      });
      addSection(
        oIntent,
        asksOverdue
          ? `**Overdue Invoices (Showing ${Math.min(6, targetList.length)} of ${targetList.length}):**\n${lines.join("\n")}`
          : `**Priority Payables & MSME Exposure (${asOfDate}):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksPoMismatch) {
    if (scopedPoMismatches.length === 0) {
      addSection(
        "po_mismatch",
        hasEntityScope
          ? "**PO Mismatches:** Zero matching active invoices currently have PO mismatches."
          : `**PO Mismatches:** Zero active invoices currently have PO mismatches (${purchaseOrders.length} PO(s) checked).`
      );
    } else {
      const lines = scopedPoMismatches.slice(0, 8).map((inv) => {
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        const mismatchTitles = (inv.discrepancies ?? [])
          .filter((d) => d.category === "po_mismatch" && d.status === "open")
          .map((d) => d.title)
          .slice(0, 2);
        const detailSuffix =
          mismatchTitles.length > 0 ? ` — ${mismatchTitles.join("; ")}` : "";
        return `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): Status **${inv.po_match_status}** | PO: ${inv.po_number ?? "Unlinked"}${detailSuffix}`;
      });
      addSection(
        "po_mismatch",
        `**Invoices with PO Mismatches (Showing ${Math.min(8, scopedPoMismatches.length)} of ${scopedPoMismatches.length}):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksDiscrepancy) {
    if (scopedOpenDiscrepancies.length === 0) {
      addSection(
        "discrepancy",
        `**Open Discrepancies:** Zero open discrepancies across ${scopedActive.length} matching active invoice(s).`
      );
    } else {
      const lines = scopedOpenDiscrepancies
        .slice(0, 8)
        .map(({ invoice, discrepancy }) => {
          citations.push({
            type: "invoice",
            id: invoice.id,
            label: `${invoice.invoice_number}: ${discrepancy.title}`,
          });
          return `- **${invoice.invoice_number}** [${discrepancy.severity.toUpperCase()}]: ${discrepancy.title} — ${discrepancy.explanation}`;
        });
      addSection(
        "discrepancy",
        `**Open Discrepancies (Showing ${Math.min(8, scopedOpenDiscrepancies.length)} of ${scopedOpenDiscrepancies.length} open):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksDuplicate) {
    if (scopedDuplicates.length === 0) {
      addSection(
        "duplicate_review",
        matchedInvoices.length > 0
          ? `**Duplicate Review Queue:** ${matchedInvoices.map((i) => i.invoice_number).join(", ")} is not currently flagged as a suspected or confirmed duplicate.`
          : hasEntityScope
            ? "**Duplicate Review Queue:** No suspected or confirmed duplicate invoices are flagged for the requested vendor."
            : "**Duplicate Review Queue:** No suspected or confirmed duplicate invoices are flagged in this workspace."
      );
    } else {
      const lines = scopedDuplicates.slice(0, 8).map((inv) => {
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        const suffix = isConfirmedDuplicate(inv)
          ? " (excluded from active payable & tax totals)"
          : "";
        return `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): flagged as **${getDuplicateDisplayLabel(inv.duplicate_status)}**${suffix}`;
      });
      addSection(
        "duplicate_review",
        `**Duplicate Review Queue (Showing ${Math.min(8, scopedDuplicates.length)} of ${scopedDuplicates.length} flagged):**\n${lines.join("\n")}`
      );
    }
  }

  if (asksDispute) {
    // L-02: Compute true remaining outstanding exposure via payment ledger (never raw inv.amount).
    if (scopedDisputed.length === 0) {
      addSection(
        "dispute",
        hasEntityScope
          ? "**Sec. 2(b) Disputes:** No active defect disputes for the requested entity."
          : "**Sec. 2(b) Disputes:** No active defect disputes."
      );
    } else {
      const lines = scopedDisputed.map((inv) => {
        const bal = computeInvoiceBalance(inv, inv.payments, asOfDate);
        citations.push({ type: "invoice", id: inv.id, label: inv.invoice_number });
        return `- **${inv.invoice_number}** (${inv.vendor?.name ?? "Unknown"}): Principal **${fmtInr(bal.totalAmount)}**, Confirmed Paid **${fmtInr(bal.confirmedPaid)}**, Remaining Outstanding **${fmtInr(bal.outstandingAmount)}** — Objection on ${inv.written_objection_date ?? "recorded date"}; clock paused until resolution.`;
      });
      addSection("dispute", `**Active Defect Disputes:**\n${lines.join("\n")}`);
    }
  }

  if (asksPortfolio || (answerSections.length === 0 && hasFinancialSignal)) {
    const confirmedDupCount = invoices.filter(isConfirmedDuplicate).length;
    const suspectedDupCount = duplicates.length - confirmedDupCount;
    addSection(
      "portfolio",
      `**Portfolio Cash Summary (${company.name}):**\n` +
        `- Total Active Billed: **${fmtInr(portfolio.totalBilled)}** across ${activeInvoices.length} active invoice(s) (${confirmedDupCount} confirmed duplicate(s) excluded; ${suspectedDupCount} suspected duplicate(s) remain included pending review)\n` +
        `- Confirmed Paid: **${fmtInr(portfolio.totalConfirmedPaid)}**\n` +
        `- Total Active Outstanding: **${fmtInr(portfolio.totalOutstanding)}** (${portfolio.overdueCount} overdue totaling ${fmtInr(portfolio.overdueAmount)})\n` +
        `- Available Budget: **${fmtInr(Number(company.available_cash_budget ?? 0))}** | Allocated Tax Shield Protected: **${fmtInr(arbitrage.estimatedTaxImpactProtected)}** | Unfunded Risk: **${fmtInr(arbitrage.unfundedTaxExposure)}**`
    );
  }

  if (answerSections.length === 0 && !hasFinancialSignal) {
    const clarifyMsg =
      `I couldn't tell which **${company.name}** financial record or rule you're asking about.\n\n` +
      `Ask specifically about **invoices, overdue dues, PO mismatches, disputes, duplicates, payments, vendors, or tax shield impact**, or pick a prompt below.`;
    return {
      answer: clarifyMsg,
      facts,
      citations: [],
      evidenceItems: [],
      suggestedQuestions: DEFAULT_SUGGESTED_QUESTIONS,
      skipLlm: true,
      intent: "ambiguous",
      primaryIntent: "ambiguous",
      matchedIntents: ["ambiguous"],
      isMultiIntent: false,
      answerSections: [{ intent: "ambiguous", content: clarifyMsg }],
    };
  }

  // Deterministic canonical intent ordering (L-03) so phrasing order does not alter primaryIntent
  const CANONICAL_INTENT_ORDER: CopilotIntent[] = [
    "invoice_comparison",
    "vendor_comparison",
    "invoice_lookup",
    "vendor_lookup",
    "dispute",
    "overdue",
    "po_mismatch",
    "discrepancy",
    "duplicate_review",
    "payment_history",
    "tax_shield",
    "vendor_summary",
    "portfolio",
  ];
  const orderedSections = [...answerSections].sort(
    (a, b) =>
      CANONICAL_INTENT_ORDER.indexOf(a.intent) - CANONICAL_INTENT_ORDER.indexOf(b.intent)
  );
  const matchedIntents = orderedSections.map((s) => s.intent);
  const primaryIntent: CopilotIntent = matchedIntents[0] ?? "portfolio";
  const isMultiIntent = matchedIntents.length > 1;

  citations.push({
    type: "statutory_rule",
    label:
      company.tax_regime === "ITA_1961_43BH"
        ? "Income-tax Act 1961 Sec. 43B(h) & MSMED Act Sec. 15/16"
        : "Income-tax Act 2025 Sec. 37(2)(g) & MSMED Act Sec. 15/16",
  });

  const evidenceItems = buildEvidenceItems({
    company,
    activeInvoices,
    duplicateInvoices: ctx.duplicateInvoices,
    purchaseOrders,
    arbitrage,
    asOfDate,
    matchedInvoices,
    matchedVendors,
    primaryIntent,
  });

  const suggestedQuestions =
    primaryIntent === "overdue"
      ? [
          "Which invoice should I pay first and why?",
          "Show PO mismatches for overdue bills",
          "How much is confirmed paid vs total outstanding?",
        ]
      : primaryIntent === "po_mismatch"
        ? [
            "Show all open discrepancies",
            "Which invoice should I pay first and why?",
            "Are there any confirmed duplicates?",
          ]
        : primaryIntent === "dispute"
          ? [
              "Show all overdue invoices excluding disputes",
              "Summarize vendor exposure by outstanding amount",
            ]
          : DEFAULT_SUGGESTED_QUESTIONS.slice(0, 3);

  return {
    answer: orderedSections.map((s) => s.content).join("\n\n"),
    facts,
    citations,
    evidenceItems,
    suggestedQuestions,
    skipLlm: false,
    intent: primaryIntent,
    primaryIntent,
    matchedIntents,
    isMultiIntent,
    answerSections: orderedSections,
  };
}
