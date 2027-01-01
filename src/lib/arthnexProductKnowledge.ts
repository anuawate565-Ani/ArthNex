export type ProductKnowledgeTopic =
  | "overview"
  | "modules"
  | "tax_rules"
  | "three_way_match"
  | "copilot"
  | "demo_sandbox"
  | "security"
  | "compliance"
  | "limitations";

export interface ProductKnowledgeSection {
  topic: ProductKnowledgeTopic;
  title: string;
  summary: string;
  bullets: string[];
}

/**
 * Verified ArthaNex product documentation for grounded Copilot explanations.
 * Contains ONLY real implemented capabilities — zero fabricated customer metrics,
 * traction claims, or unverified legal/tax guarantees.
 */
export const ARTHANEX_PRODUCT_KNOWLEDGE: Record<
  ProductKnowledgeTopic,
  ProductKnowledgeSection
> = {
  overview: {
    topic: "overview",
    title: "About ArthaNex",
    summary:
      "ArthaNex is an AI-powered MSME payable compliance, tax-shield optimization, and financial intelligence platform built for Indian finance teams.",
    bullets: [
      "Tracks **MSMED Act Sec. 15/16** statutory payment deadlines (15 days without written agreement, up to 45 days with written agreement) and **Income-tax Act** deductibility cutoffs (**Sec. 43B(h)** for FY 2025-26 and **Sec. 37(2)(g)** for FY 2026-27).",
      "Combines deterministic financial math, durable PostgreSQL RLS ledgers, 3-way PO matching, and a Hybrid AI Financial Copilot.",
      "Every financial calculation stays 100% deterministic; LLMs interpret natural-language questions, choose approved read-only tools, and explain verified evidence.",
    ],
  },
  modules: {
    topic: "modules",
    title: "Core Platform Modules",
    summary: "ArthaNex organizes MSME payable workflows into seven integrated views:",
    bullets: [
      "**Dashboard:** Real-time outstanding balance, overdue exposure, PO variances, urgent MSME vendors, and FY tax-shield summary.",
      "**Invoices:** Searchable ledger with PDF auto-extraction, Udyam verification, duplicate detection, payment/reversal tracking, and Sec. 2(b) defect-objection pause clocks.",
      "**Purchase Orders & 3-Way Match:** Links POs, goods receipts (GRNs), and invoices with durable mismatch tracking.",
      "**MSME Vendors:** Tracks Udyam format validity, enterprise tier (Micro/Small/Medium), activity type, and eligibility.",
      "**Tax Optimizer:** 0/1 Knapsack liquidity allocator recommending which invoices maximize FY tax-shield protection within a chosen cash budget.",
      "**Compliance Reports:** Form MSME-1 CSV exports and workspace audit trails.",
      "**AI Financial Copilot:** Natural-language, evidence-grounded assistant supporting English, paraphrases, and Hinglish.",
    ],
  },
  tax_rules: {
    topic: "tax_rules",
    title: "Statutory Rules & Tax-Shield Math",
    summary:
      "ArthaNex enforces statutory MSME payment windows deterministically without relying on LLM math:",
    bullets: [
      "**Written agreement with explicit credit days:** Statutory deadline is capped at 45 days from delivery/deemed acceptance.",
      "**No written agreement:** Statutory 15-day rule applies.",
      "**Defect objections (MSMED Sec. 2(b)):** Recorded written objections pause the statutory clock until resolution.",
      "**Compound interest (Sec. 16):** Calculated at 3x RBI Bank Rate with monthly rests using the active verified RBI rate (never hardcoded silently when unavailable).",
      "**Tax regimes:** Supports **ITA 1961 Sec. 43B(h)** and **ITA 2025 Sec. 37(2)(g)** deductibility comparisons across FY boundaries.",
    ],
  },
  three_way_match: {
    topic: "three_way_match",
    title: "Purchase Orders, GRNs & 3-Way Match",
    summary:
      "Prevents overpayment and cross-vendor billing mismatches using durable PostgreSQL matching:",
    bullets: [
      "Compares **Purchase Order (PO)** authorized quantities/prices, **Goods Receipt (GRN)** accepted quantities, and **Invoice** billed values.",
      "Rejects cross-vendor PO links and over-allocation beyond authorized quantities/balances.",
      "Flags mismatches and discrepancies directly inside the Invoice audit drawer and Copilot evidence trail.",
    ],
  },
  copilot: {
    topic: "copilot",
    title: "Hybrid AI Financial Copilot",
    summary:
      "ArthaNex uses a multi-provider Hybrid AI Copilot backed by deterministic financial tools:",
    bullets: [
      "**Semantic understanding:** Uses Groq (`openai/gpt-oss-120b`) and Gemini (`gemini-3.1-flash-lite`) sequentially to understand natural language, typos, follow-ups, multi-intent questions, and Hinglish.",
      "**Allowlisted read-only tools:** Can query invoices, vendors, POs, payments, reversals, discrepancies, disputes, liquidity recommendations, and verified product docs — never arbitrary SQL or write mutations.",
      "**Automatic failover & circuit breaker:** Seamlessly routes across authorized Groq and Gemini slots with cooldown recovery and deterministic fallback if all providers fail.",
      "**Evidence & audit trail:** Every financial reply links to an expandable row-level proof table.",
    ],
  },
  demo_sandbox: {
    topic: "demo_sandbox",
    title: "Judge Demo Sandbox vs Registered Workspace",
    summary:
      "ArthaNex provides frictionless, isolated evaluation without shared demo passwords:",
    bullets: [
      "**Isolated anonymous workspace:** Each visitor receives a unique Supabase Auth UID and a private `is_sandbox = true` synthetic company workspace.",
      "**Synthetic reporting date:** The demo dataset uses a fixed synthetic snapshot date (e.g., `2027-03-23`) so FY-end urgency scenarios remain reproducible regardless of today's real calendar date.",
      "**Safe outbound guards:** Public demo workspaces cannot send real Brevo emails or read any other user's data.",
      "**Reset anytime:** Visitors can restore synthetic demo records via **Reset Demo Data** without affecting others.",
    ],
  },
  security: {
    topic: "security",
    title: "Security & Tenant Isolation",
    summary: "Security is enforced at the database, API, and AI orchestration layers:",
    bullets: [
      "**PostgreSQL Row-Level Security (RLS):** Every tenant table strictly scopes access by `owner_id = auth.uid()`, plus server-side `owner_id` checks on every API route.",
      "**Durable atomic budgets & rate limits:** Shared PostgreSQL RPCs enforce multi-instance rate limits, AI usage budgets, and active concurrency leases.",
      "**Prompt-injection & XSS defenses:** Untrusted user text and document fields are XML-escaped and isolated from system rules; Markdown is rendered through pure-React `SafeMarkdown` (zero raw HTML).",
      "**Verified claim guardrails:** Numeric, vendor attribution, word-number, and duplicate-exclusion checks suppress unsupported AI claims automatically.",
    ],
  },
  compliance: {
    topic: "compliance",
    title: "Compliance & Reporting Exports",
    summary: "Audit-ready CSV exports reflect confirmed ledger records:",
    bullets: [
      "**Form MSME-1 CSV:** Includes eligible MSME overdue exposures with confirmed duplicates excluded.",
      "**Audit Trail:** Tracks invoice creations, payments, reversals, defect objections, and discrepancy resolutions.",
      "**Duplicate Safety:** Confirmed duplicates are excluded from active payable, overdue, and tax-shield totals across dashboard, optimizer, exports, and Copilot.",
    ],
  },
  limitations: {
    topic: "limitations",
    title: "Scope & Important Limitations",
    summary: "ArthaNex is strictly an advisory financial intelligence tool:",
    bullets: [
      "**Read-only Copilot:** Cannot execute payments, delete/modify records, run arbitrary SQL, or send emails on your behalf.",
      "**Not legal or tax advice:** Statutory estimates and Form MSME-1 exports should always be reviewed by a qualified Chartered Accountant before filing.",
      "**Synthetic demo data:** Pre-seeded Judge Demo figures represent fictional companies for evaluation, not real customer outcomes.",
      "**Domain focused:** Designed for MSME finance, invoices, POs, payments, and compliance — not a general-purpose chatbot.",
    ],
  },
};

export function getAllProductKnowledgeCompact(): string {
  return Object.values(ARTHANEX_PRODUCT_KNOWLEDGE)
    .map(
      (sec) =>
        `### ${sec.title}\n${sec.summary}\n${sec.bullets.map((b) => `- ${b}`).join("\n")}`
    )
    .join("\n\n");
}

export function formatProductKnowledgeSection(
  topic: ProductKnowledgeTopic = "overview"
): string {
  const sec = ARTHANEX_PRODUCT_KNOWLEDGE[topic] ?? ARTHANEX_PRODUCT_KNOWLEDGE.overview;
  if (topic === "overview") {
    return (
      `**${sec.title}**\n\n${sec.summary}\n\n` +
      sec.bullets.map((b) => `- ${b}`).join("\n") +
      `\n\n**Key modules:** Dashboard, Invoices (PDF extraction), Purchase Orders (3-way match), MSME Vendors, Tax Optimizer, Compliance Reports (MSME-1 CSV), and this AI Financial Copilot.`
    );
  }
  return `**${sec.title}**\n\n${sec.summary}\n\n${sec.bullets.map((b) => `- ${b}`).join("\n")}`;
}

/**
 * Simple Levenshtein edit distance used for typo-tolerant matching of product
 * names and vendor identifiers (never hardcoding specific typo strings).
 */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Fuzzy detects if a user question mentions "ArthaNex" / "ArthNex" even with
 * realistic spelling/typing noise (e.g. missing/extra/adjacent punctuation char).
 */
export function mentionsProductNameFuzzy(text: string): boolean {
  const cleanedTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((t) => t.length >= 5 && t.length <= 12);
  for (const tok of cleanedTokens) {
    if (tok === "arthanex" || tok === "arthnex") return true;
    if (
      tok.startsWith("arth") &&
      (editDistance(tok, "arthanex") <= 2 || editDistance(tok, "arthnex") <= 2)
    ) {
      return true;
    }
  }
  return false;
}

export function detectProductTopic(question: string): ProductKnowledgeTopic | null {
  const q = question.toLowerCase();
  const hasBrand = mentionsProductNameFuzzy(q);
  const asksAboutProduct =
    hasBrand ||
    /\b(?:what\s+(?:is|does)\s+(?:this\s+app|this\s+platform|the\s+platform|it\s+do)|how\s+does\s+this\s+(?:app|tool|platform)\s+work|what\s+features|modules|tell\s+me\s+about\s+(?:this\s+app|yourself|this\s+tool))\b/i.test(
      q
    );
  if (!asksAboutProduct) return null;

  if (/\b(?:tax|43b|37\(2\)|sec\.?\s*15|sec\.?\s*16|interest|rbi|statutory)\b/i.test(q)) {
    return "tax_rules";
  }
  if (/\b(?:3-way|three-way|grn|purchase\s+order|\bpo\b|match)\b/i.test(q)) {
    return "three_way_match";
  }
  if (/\b(?:copilot|ai\s+work|groq|gemini|llm|failover|hybrid)\b/i.test(q)) {
    return "copilot";
  }
  if (/\b(?:sandbox|demo|synthetic|reporting\s+date|2027-03-23)\b/i.test(q)) {
    return "demo_sandbox";
  }
  if (/\b(?:security|rls|privacy|inject|encrypt|safe|isolation|tenant|auth)\b/i.test(q)) {
    return "security";
  }
  if (/\b(?:msme-1|csv|export|report|compliance|audit)\b/i.test(q)) {
    return "compliance";
  }
  if (/\b(?:limit|cannot|cant|scope|disclaimer|legal\s+advice)\b/i.test(q)) {
    return "limitations";
  }
  if (/\b(?:feature|module|what\s+can\s+it|capabilities|tabs|pages)\b/i.test(q)) {
    return "modules";
  }
  return "overview";
}
