import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { loadAiRouterConfig } from "@/lib/security/ai/config";
import { createDurableAiBudgetClient } from "@/lib/security/ai/distributedBudget";
import { AiProviderRouter } from "@/lib/security/ai/router";
import { handleAssistantQuery } from "@/lib/security/assistantHandler";
import { createDistributedRateLimiter } from "@/lib/security/distributedRateLimit";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
} from "@/lib/security/errors";
import type { Company, Invoice, PurchaseOrder, RbiBankRate } from "@/lib/types";

export async function POST(req: Request) {
  const logger = createDefaultLogger();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceRoleKey) {
    logger.error("assistant.supabase_config_missing");
    const res = errorResponse(500, GENERIC_ERRORS.configError);
    return NextResponse.json(res.body, { status: res.status });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const asyncRateLimiter = createDistributedRateLimiter({
    allowDevFallback: process.env.NODE_ENV === "development",
    executeRpc: async (params) => {
      const { data, error } = await supabaseAdmin.rpc(
        "check_distributed_rate_limit",
        params
      );
      return { data: data ?? null, error };
    },
  });

  const aiConfig = loadAiRouterConfig();
  const durableBudget = createDurableAiBudgetClient({
    config: {
      globalScopeName: "arthnex_copilot_global",
      sessionLimit: aiConfig.sessionBudgetLimit,
      sessionWindowMs: aiConfig.sessionBudgetWindowMs,
      globalLimit: aiConfig.globalBudgetLimit,
      globalWindowMs: aiConfig.globalBudgetWindowMs,
      maxSessionConcurrency: 2,
      maxGlobalConcurrency: 12,
      leaseTtlSeconds: 30,
    },
    consumeRpc: async (args) => {
      const { data, error } = await supabaseAdmin.rpc("consume_ai_usage_budget", args);
      return { data: data ?? null, error };
    },
    releaseRpc: async (args) => {
      const { error } = await supabaseAdmin.rpc("release_ai_concurrency_lease", args);
      return { error };
    },
  });

  const aiRouter = new AiProviderRouter({
    config: aiConfig,
    consumeExternalBudget: (sessionKey) => durableBudget.consume(sessionKey),
    releaseExternalLease: (leaseId) => durableBudget.release(leaseId),
  });

  const result = await handleAssistantQuery(req, {
    asyncRateLimiter,
    enableToolPlanner: true,
    authVerifier: {
      async getUser(token) {
        const { data, error } = await supabaseAdmin.auth.getUser(token);
        if (error || !data.user) {
          return { user: null, error: true };
        }
        const rawIsAnon: unknown = (data.user as { is_anonymous?: unknown }).is_anonymous;
        return {
          user: {
            id: data.user.id,
            isAnonymous: typeof rawIsAnon === "boolean" ? rawIsAnon : undefined,
            accountType:
              rawIsAnon === true
                ? "anonymous"
                : rawIsAnon === false
                  ? "registered"
                  : "unknown",
            emailConfirmed:
              typeof data.user.email_confirmed_at === "string" &&
              Number.isFinite(Date.parse(data.user.email_confirmed_at)),
          },
          error: false,
        };
      },
    },
    repo: {
      async findAuthorizedCompany(companyId, userId) {
        // R3-H-01: Strict tenant isolation — never expose PUBLIC_DEMO_COMPANY_ID
        // or any company not explicitly owned by the authenticated caller.
        if (companyId) {
          const { data, error } = await supabaseAdmin
            .from("companies")
            .select("*")
            .eq("id", companyId)
            .eq("owner_id", userId)
            .maybeSingle();
          if (error) throw new Error("Company lookup failed");
          return (data as Company | null) ?? null;
        }
        return null;
      },
      async loadCompanyWorkspace(companyId) {
        const [invRes, poRes, rateRes] = await Promise.all([
          supabaseAdmin
            .from("invoices")
            .select(
              "*, vendor:vendors(*), defect_objections(*), line_items:invoice_line_items(*), payments:invoice_payments(*), discrepancies:invoice_discrepancies(*)"
            )
            .eq("company_id", companyId),
          supabaseAdmin
            .from("purchase_orders")
            .select("*, line_items:po_line_items(*), vendor:vendors(*)")
            .eq("company_id", companyId),
          supabaseAdmin
            .from("rbi_bank_rates")
            .select("*")
            .order("effective_from", { ascending: false }),
        ]);

        if (invRes.error || poRes.error || rateRes.error) {
          throw new Error("Workspace load failed");
        }

        return {
          invoices: (invRes.data ?? []) as Invoice[],
          purchaseOrders: (poRes.data ?? []) as PurchaseOrder[],
          rbiRates: (rateRes.data ?? []) as RbiBankRate[],
        };
      },
    },
    aiRouter,
    groqApiKey: process.env.GROQ_API_KEY,
    logger,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
