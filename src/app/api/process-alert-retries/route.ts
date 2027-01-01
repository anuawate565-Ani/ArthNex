import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
} from "@/lib/security/errors";
import {
  type NotificationQueueMetrics,
  type NotificationRetryRepository,
  processNotificationRetryBatch,
  type RetryInvoiceContext,
  type RetryQueueJob,
} from "@/lib/security/retryQueue";
import type { RbiBankRate } from "@/lib/types";

function buildRetryRepo():
  | (NotificationRetryRepository & {
      authorizeRecipient: (companyId: string, email: string) => Promise<boolean>;
    })
  | null {
  const logger = createDefaultLogger();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceRoleKey) {
    logger.error("retry_queue.supabase_config_missing");
    return null;
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async claimBatch({ batchSize, leaseSeconds }) {
      const { data, error } = await supabaseAdmin.rpc("claim_notification_retry_batch", {
        p_batch_size: batchSize,
        p_lease_seconds: leaseSeconds,
      });
      if (error) throw new Error("Retry claim failed");
      return (data ?? []) as RetryQueueJob[];
    },
    async authorizeRecipient(companyId: string, email: string) {
      const { data, error } = await supabaseAdmin.rpc("authorized_alert_recipient", {
        p_company: companyId,
        p_email: email,
      });
      return !error && data === true;
    },
    async loadInvoiceContext({ companyId, invoiceId }) {
      const { data, error } = await supabaseAdmin
        .from("invoices")
        .select(
          "id, company_id, invoice_number, amount, paid_amount, duplicate_status, final_statutory_payment_deadline, rule_applied_note, status, alert_15d_sent, alert_5d_sent, company:companies(id, name, tax_regime, tax_slab_rate, rbi_bank_rate_override), vendors(name, udyam_number, is_43bh_eligible)"
        )
        .eq("id", invoiceId)
        .eq("company_id", companyId)
        .maybeSingle();
      if (error) throw new Error("Invoice context lookup failed");
      if (!data) return null;
      return data as unknown as RetryInvoiceContext;
    },
    async listRbiBankRates() {
      const { data } = await supabaseAdmin
        .from("rbi_bank_rates")
        .select("*")
        .order("effective_from", { ascending: false });
      return (data ?? []) as RbiBankRate[];
    },
    async markRequestStarted({ id, companyId, claimToken, leaseSeconds = 120 }) {
      const { data, error } = await supabaseAdmin.rpc(
        "mark_notification_request_started",
        {
          p_id: id,
          p_company_id: companyId,
          p_claim_token: claimToken,
          p_lease_seconds: leaseSeconds,
        }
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
    async markInvoiceAlertSentDirect({
      companyId,
      invoiceId,
      sentCol,
      claimCol,
      tokenCol,
    }) {
      const patch: Record<string, unknown> = { [sentCol]: true, [tokenCol]: null };
      if (claimCol) patch[claimCol] = null;
      let query = supabaseAdmin.from("invoices").update(patch).eq("id", invoiceId);
      if (companyId) query = query.eq("company_id", companyId);
      const { data, error } = await query.select("id");
      return error || !Array.isArray(data) || data.length === 0 ? "db_error" : "updated";
    },
    async finalizeDelivered({ id, companyId, claimToken, messageId }) {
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
    async finalizeFailure({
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
    async getMetrics() {
      const { data, error } = await supabaseAdmin.rpc("get_notification_queue_metrics", {
        p_company_id: null,
      });
      if (error || !Array.isArray(data) || data.length === 0) {
        // Priority J: never convert unknown metric state into misleading zeros
        return null;
      }
      const row = data[0] as NotificationQueueMetrics;
      return {
        queued_count: Number(row.queued_count ?? 0),
        retry_count: Number(row.retry_count ?? 0),
        delivered_count: Number(row.delivered_count ?? 0),
        dead_letter_count: Number(row.dead_letter_count ?? 0),
        permanent_failure_count: Number(row.permanent_failure_count ?? 0),
        delivery_unknown_count: Number(row.delivery_unknown_count ?? 0),
        cancelled_count: Number(row.cancelled_count ?? 0),
        latest_failure_category: row.latest_failure_category ?? null,
      };
    },
  };
}

/**
 * Scheduled retry processor for failed/rate-limited alert deliveries.
 *
 * Scheduling SLA (DEF-08):
 * `vercel.json` invokes `/api/send-alerts` once daily at 09:00 UTC and
 * `/api/process-alert-retries` once daily at 10:00 UTC (Vercel Hobby cron cadence).
 * Exponential backoff inside `retryQueue.ts` sets the earliest eligible
 * `next_attempt_at`, so transient 429/5xx failures can wait up to ~24 hours
 * before the next scheduled cron run unless triggered manually or moved to
 * a sub-daily scheduler on a supporting plan.
 */
async function handle(req: Request) {
  const repo = buildRetryRepo();
  if (!repo) {
    const err = errorResponse(500, GENERIC_ERRORS.configError);
    return NextResponse.json(err.body, { status: err.status });
  }
  const result = await processNotificationRetryBatch(req, {
    authorizeRecipient: repo.authorizeRecipient,
    repo,
    env: {
      cronSecret: process.env.CRON_SECRET,
      brevoApiKey: process.env.BREVO_API_KEY,
      brevoSenderEmail: process.env.BREVO_SENDER_EMAIL,
      alertRecipientEmail: process.env.ALERT_RECIPIENT_EMAIL,
    },
  });
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
