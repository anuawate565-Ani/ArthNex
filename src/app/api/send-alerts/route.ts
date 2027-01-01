import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import {
  type AlertCompanyRow,
  type AlertInvoiceRow,
  type AlertsHandlerDeps,
  handleCronSendAlerts,
  handleUserSendAlerts,
} from "@/lib/security/alertsHandler";
import { createDistributedRateLimiter } from "@/lib/security/distributedRateLimit";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
} from "@/lib/security/errors";
import type { RbiBankRate } from "@/lib/types";

function buildAlertsDeps(): AlertsHandlerDeps | null {
  const logger = createDefaultLogger();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceRoleKey) {
    logger.error("alerts.supabase_config_missing");
    return null;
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

  return {
    logger,
    asyncRateLimiter,
    authorizeRecipient: async (companyId, email) => {
      const { data, error } = await supabaseAdmin.rpc("authorized_alert_recipient", {
        p_company: companyId,
        p_email: email,
      });
      return !error && data === true;
    },
    env: {
      cronSecret: process.env.CRON_SECRET,
      brevoApiKey: process.env.BREVO_API_KEY,
      brevoSenderEmail: process.env.BREVO_SENDER_EMAIL,
      alertRecipientEmail: process.env.ALERT_RECIPIENT_EMAIL,
    },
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
            email: data.user.email ?? undefined,
          },
          error: false,
        };
      },
    },
    repo: {
      async findOwnedCompany(companyId, userId) {
        const { data, error } = await supabaseAdmin
          .from("companies")
          .select(
            "id, owner_id, is_sandbox, name, tax_regime, tax_slab_rate, rbi_bank_rate_override"
          )
          .eq("id", companyId)
          .eq("owner_id", userId)
          .maybeSingle();
        if (error) {
          throw new Error("Company lookup error");
        }
        return (data as AlertCompanyRow | null) ?? null;
      },
      async listProductionCompanies() {
        const { data, error } = await supabaseAdmin
          .from("companies")
          .select(
            "id, owner_id, is_sandbox, name, tax_regime, tax_slab_rate, rbi_bank_rate_override"
          )
          .not("owner_id", "is", null)
          .eq("is_sandbox", false)
          .order("created_at", { ascending: true })
          .limit(100);
        if (error) {
          throw new Error("Cron company query error");
        }
        return (data ?? []) as AlertCompanyRow[];
      },
      async listProductionCompaniesPage({ afterCreatedAt, afterId, pageSize }) {
        const { data, error } = await supabaseAdmin.rpc(
          "list_production_companies_page",
          {
            p_after_created_at: afterCreatedAt,
            p_after_id: afterId,
            p_page_size: pageSize,
          }
        );
        if (error) {
          throw new Error("Cron paginated company query error");
        }
        return (data ?? []) as Array<AlertCompanyRow & { created_at?: string }>;
      },
      async listRbiBankRates() {
        const { data } = await supabaseAdmin
          .from("rbi_bank_rates")
          .select("*")
          .order("effective_from", { ascending: false });
        return (data ?? []) as RbiBankRate[];
      },
      async listPendingInvoices(companyId) {
        const { data, error } = await supabaseAdmin
          .from("invoices")
          .select(
            "id, company_id, invoice_number, amount, paid_amount, duplicate_status, final_statutory_payment_deadline, rule_applied_note, status, alert_15d_sent, alert_15d_claimed_at, alert_5d_sent, alert_5d_claimed_at, vendors(name, udyam_number, is_43bh_eligible)"
          )
          .eq("company_id", companyId)
          .eq("status", "Pending")
          .not("final_statutory_payment_deadline", "is", null);
        if (error || !data) {
          throw new Error("Invoice query error");
        }
        return data as unknown as AlertInvoiceRow[];
      },
      async reserveDelivery({
        idempotencyKey,
        companyId,
        invoiceId,
        notificationType,
        alertTier,
        asOfDate,
        maxAttempts = 5,
        leaseSeconds = 120,
      }) {
        const { data, error } = await supabaseAdmin.rpc("reserve_notification_delivery", {
          p_idempotency_key: idempotencyKey,
          p_company_id: companyId,
          p_invoice_id: invoiceId,
          p_notification_type: notificationType,
          p_alert_tier: alertTier,
          p_as_of_date: asOfDate,
          p_max_attempts: maxAttempts,
          p_lease_seconds: leaseSeconds,
        });
        if (error || !Array.isArray(data) || data.length === 0) {
          throw new Error("Queue reservation failed");
        }
        return data[0] as {
          outcome: string;
          id: string;
          attempt_count: number;
          max_attempts: number;
          worker_claim_token: string | null;
        };
      },
      async markRequestStarted({ id, companyId, claimToken }) {
        const { data, error } = await supabaseAdmin.rpc(
          "mark_notification_request_started",
          { p_id: id, p_company_id: companyId, p_claim_token: claimToken }
        );
        if (error) throw new Error("Mark request started failed");
        return data === "updated" ? "updated" : "lost_ownership";
      },
      async markProviderAccepted({ id, companyId, claimToken, messageId }) {
        const { data, error } = await supabaseAdmin.rpc(
          "mark_notification_provider_accepted",
          {
            p_id: id,
            p_company_id: companyId,
            p_claim_token: claimToken,
            p_message_id: messageId,
          }
        );
        if (error) throw new Error("Mark provider accepted failed");
        return data === "updated" ? "updated" : "lost_ownership";
      },
      async finalizeDeliveryDelivered({ id, companyId, claimToken, messageId }) {
        const { data, error } = await supabaseAdmin.rpc(
          "finalize_notification_retry_delivered_scoped",
          {
            p_id: id,
            p_company_id: companyId,
            p_claim_token: claimToken,
            p_message_id: messageId,
          }
        );
        if (error || data !== "updated") return "lost_ownership";
        return "updated";
      },
      async finalizeDeliveryFailure({
        id,
        companyId,
        claimToken,
        nextStatus,
        nextAttemptAtIso,
        failureCategory,
        httpStatus,
        errorCode,
        cancelledReason,
        providerMessageId,
      }) {
        const { data, error } = await supabaseAdmin.rpc(
          "finalize_notification_retry_failure_scoped",
          {
            p_id: id,
            p_company_id: companyId,
            p_claim_token: claimToken,
            p_next_status: nextStatus,
            p_next_attempt_at: nextAttemptAtIso,
            p_failure_category: failureCategory,
            p_http_status: httpStatus,
            p_error_code: errorCode,
            p_cancelled_reason: cancelledReason ?? null,
            p_provider_message_id: providerMessageId ?? null,
          }
        );
        if (error || data !== "updated") return "lost_ownership";
        return "updated";
      },
      async claimInvoiceAlert({
        companyId,
        invoiceId,
        sentCol,
        claimCol,
        tokenCol,
        claimToken,
        claimNowIso,
        staleClaimCutoffIso,
      }) {
        let query = supabaseAdmin
          .from("invoices")
          .update({ [claimCol]: claimNowIso, [tokenCol]: claimToken })
          .eq("id", invoiceId)
          .eq(sentCol, false)
          .or(`${claimCol}.is.null,${claimCol}.lt.${staleClaimCutoffIso}`);
        if (companyId) query = query.eq("company_id", companyId);
        const { data, error } = await query.select("id");
        if (error) {
          return { status: "db_error" };
        }
        if (!Array.isArray(data) || data.length === 0) {
          return { status: "conflict" };
        }
        return { status: "claimed" };
      },
      async markInvoiceAlertSent({
        companyId,
        invoiceId,
        sentCol,
        claimCol,
        tokenCol,
        claimToken,
      }) {
        const patch: Record<string, unknown> = { [sentCol]: true, [tokenCol]: null };
        if (claimCol) patch[claimCol] = null;
        let query = supabaseAdmin
          .from("invoices")
          .update(patch)
          .eq("id", invoiceId)
          .eq(tokenCol, claimToken)
          .eq(sentCol, false);
        if (companyId) query = query.eq("company_id", companyId);
        const { data, error } = await query.select("id");
        if (error) {
          return { status: "db_error" };
        }
        if (!Array.isArray(data) || data.length === 0) {
          return { status: "lost_ownership" };
        }
        return { status: "updated" };
      },
      async releaseInvoiceAlertClaim({
        companyId,
        invoiceId,
        sentCol,
        claimCol,
        tokenCol,
        claimToken,
      }) {
        let query = supabaseAdmin
          .from("invoices")
          .update({ [claimCol]: null, [tokenCol]: null })
          .eq("id", invoiceId)
          .eq(tokenCol, claimToken)
          .eq(sentCol, false);
        if (companyId) query = query.eq("company_id", companyId);
        const { data, error } = await query.select("id");
        if (error) {
          return { status: "db_error" };
        }
        if (!Array.isArray(data) || data.length === 0) {
          return { status: "lost_ownership" };
        }
        return { status: "released" };
      },
    },
  };
}

// GET /api/send-alerts — CRON ONLY (matches Vercel Cron HTTP method)
export async function GET(req: Request) {
  const deps = buildAlertsDeps();
  if (!deps) {
    const res = errorResponse(500, GENERIC_ERRORS.configError);
    return NextResponse.json(res.body, { status: res.status });
  }
  const result = await handleCronSendAlerts(req, deps);
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}

// POST /api/send-alerts — NON-ANONYMOUS USER ONLY
export async function POST(req: Request) {
  const deps = buildAlertsDeps();
  if (!deps) {
    const res = errorResponse(500, GENERIC_ERRORS.configError);
    return NextResponse.json(res.body, { status: res.status });
  }
  const result = await handleUserSendAlerts(req, deps);
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
