import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createDistributedRateLimiter } from "@/lib/security/distributedRateLimit";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
} from "@/lib/security/errors";
import { handleExtractInvoice } from "@/lib/security/extractHandler";

export async function POST(req: Request) {
  const logger = createDefaultLogger();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceRoleKey) {
    logger.error("extract.supabase_config_missing");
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

  const result = await handleExtractInvoice(req, {
    asyncRateLimiter,
    allowAnonymousDemoSimulation: true,
    authVerifier: {
      async getUser(token) {
        const { data, error } = await supabaseAdmin.auth.getUser(token);
        if (error || !data.user) {
          return { user: null, error: true };
        }
        const rawIsAnon: unknown = (data.user as { is_anonymous?: unknown }).is_anonymous;
        const accountType =
          rawIsAnon === true
            ? "anonymous"
            : rawIsAnon === false
              ? "registered"
              : "unknown";
        return {
          user: {
            id: data.user.id,
            // P2-01: Never coerce missing/null/malformed is_anonymous to anonymous true
            isAnonymous: typeof rawIsAnon === "boolean" ? rawIsAnon : undefined,
            accountType,
            emailConfirmed:
              typeof data.user.email_confirmed_at === "string" &&
              Number.isFinite(Date.parse(data.user.email_confirmed_at)),
          },
          error: false,
        };
      },
    },
    // Explicit tenant boundary: the service-role client bypasses RLS,
    // so owner_id MUST be filtered here. Anonymous demo users are further
    // restricted to is_sandbox = true inside handleExtractInvoice.
    async findOwnedWorkspace(userId, requestedCompanyId) {
      const ownedCompanies = supabaseAdmin
        .from("companies")
        .select("id, owner_id, is_sandbox")
        .eq("owner_id", userId);
      if (!requestedCompanyId) return null;
      const { data, error } = await ownedCompanies
        .eq("id", requestedCompanyId)
        .maybeSingle();
      if (error) {
        throw new Error("Workspace lookup error");
      }
      return data?.id && data.owner_id === userId
        ? { id: data.id, ownerId: data.owner_id, isSandbox: data.is_sandbox === true }
        : null;
    },
    groqApiKey: process.env.GROQ_API_KEY,
    logger,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
