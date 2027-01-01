import { isConfirmedDuplicate } from "../invoicePolicy.ts";
import { computeInvoiceBalance } from "../paymentLedger.ts";
import type { DuplicateStatus, RbiBankRate, TaxRegime } from "../types.ts";
import { extractBearerToken, timingSafeSecretEqual } from "./auth.ts";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
  type HandlerResponse,
  maskEmail,
  type SecurityLogger,
} from "./errors.ts";

export const DEFAULT_RETRY_BATCH_SIZE = 10;
export const MAX_RETRY_BATCH_SIZE = 25;
export const DEFAULT_LEASE_SECONDS = 120;
export const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
export const DEFAULT_BASE_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours
export const RETRY_BREVO_TIMEOUT_MS = 8_000;

const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";
const FINALIZE_BACKOFF_MS = [100, 300] as const;

export type RetryDisposition = "retry" | "dead_letter" | "delivery_unknown";

export type RetryFailureCategory =
  | "provider_rate_limited"
  | "provider_unavailable_5xx"
  | "provider_rejected_4xx"
  | "provider_pre_delivery_network_error"
  | "provider_ambiguous_timeout"
  | "db_finalize_failed"
  | "uncertain_ownership_lost"
  | "queue_reservation_failed";

export interface ClassifiedBrevoFailure {
  disposition: RetryDisposition;
  failureCategory: RetryFailureCategory;
  retryable: boolean;
  httpStatus?: number;
  errorCode: string;
}

export interface RetryQueueJob {
  id: string;
  idempotency_key: string;
  company_id: string;
  invoice_id: string;
  notification_type: "msme_deadline_alert_15d" | "msme_deadline_alert_5d";
  alert_tier: "5-day" | "15-day";
  as_of_date: string;
  attempt_count: number;
  max_attempts: number;
  worker_claim_token: string;
}

export interface RetryInvoiceContext {
  id: string;
  company_id: string;
  invoice_number: string;
  amount: number;
  paid_amount?: number;
  duplicate_status?: DuplicateStatus;
  final_statutory_payment_deadline: string | null;
  rule_applied_note: string | null;
  status: string;
  alert_15d_sent: boolean;
  alert_5d_sent: boolean;
  company: {
    id: string;
    name: string;
    tax_regime: TaxRegime;
    tax_slab_rate: number;
    rbi_bank_rate_override: number | null;
  } | null;
  vendors: {
    name: string;
    udyam_number: string | null;
    is_43bh_eligible: boolean;
  } | null;
}

export interface NotificationQueueMetrics {
  queued_count: number;
  retry_count: number;
  delivered_count: number;
  dead_letter_count: number;
  permanent_failure_count?: number;
  delivery_unknown_count: number;
  cancelled_count?: number;
  latest_failure_category: string | null;
}

export interface NotificationRetryRepository {
  claimBatch(params: {
    batchSize: number;
    leaseSeconds: number;
  }): Promise<RetryQueueJob[]>;
  loadInvoiceContext(params: {
    companyId: string;
    invoiceId: string;
  }): Promise<RetryInvoiceContext | null>;
  listRbiBankRates(): Promise<RbiBankRate[]>;
  markRequestStarted?(params: {
    id: string;
    companyId: string;
    claimToken: string;
    leaseSeconds?: number;
  }): Promise<"updated" | "lost_ownership">;
  markProviderAccepted?(params: {
    id: string;
    companyId: string;
    claimToken: string;
    messageId: string | null;
  }): Promise<"updated" | "lost_ownership">;
  markInvoiceAlertSentDirect(params: {
    companyId?: string;
    invoiceId: string;
    sentCol: "alert_5d_sent" | "alert_15d_sent";
    claimCol?: "alert_5d_claimed_at" | "alert_15d_claimed_at";
    tokenCol: "alert_5d_claim_token" | "alert_15d_claim_token";
  }): Promise<"updated" | "db_error">;
  finalizeDelivered(params: {
    id: string;
    companyId?: string;
    claimToken: string;
    messageId: string | null;
  }): Promise<"updated" | "lost_ownership">;
  finalizeFailure(params: {
    id: string;
    companyId?: string;
    claimToken: string;
    nextStatus: "pending" | "dead_letter" | "delivery_unknown" | "cancelled";
    nextAttemptAtIso: string | null;
    failureCategory: string;
    httpStatus: number | null;
    errorCode: string;
    cancelledReason?: string | null;
    providerMessageId?: string | null;
  }): Promise<"updated" | "lost_ownership">;
  getMetrics(): Promise<NotificationQueueMetrics | null>;
}

export interface RetryProcessorDeps {
  authorizeRecipient?: (companyId: string, email: string) => Promise<boolean>;
  repo: NotificationRetryRepository;
  env: {
    cronSecret?: string;
    brevoApiKey?: string;
    brevoSenderEmail?: string;
    alertRecipientEmail?: string;
    batchSize?: number;
    leaseSeconds?: number;
  };
  fetchImpl?: typeof fetch;
  logger?: SecurityLogger;
  nowMs?: () => number;
  randomFn?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
}

export function buildAlertIdempotencyKey(params: {
  companyId: string;
  invoiceId: string;
  tier: "5-day" | "15-day";
}): string {
  return `msme_alert:${params.companyId}:${params.invoiceId}:${params.tier}`;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
  maxMs = DEFAULT_MAX_BACKOFF_MS
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxMs, Math.round(secs * 1000));
    }
    return null;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    return Math.min(maxMs, Math.max(0, delta));
  }
  return null;
}

export function computeBackoffDelayMs(params: {
  attemptCount: number;
  retryAfterHeader?: string | null;
  nowMs?: number;
  baseMs?: number;
  maxMs?: number;
  randomFn?: () => number;
}): number {
  const nowMs = params.nowMs ?? Date.now();
  const baseMs = params.baseMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxMs = params.maxMs ?? DEFAULT_MAX_BACKOFF_MS;
  const randomFn = params.randomFn ?? Math.random;

  const retryAfter = parseRetryAfterMs(params.retryAfterHeader, nowMs, maxMs);
  if (retryAfter !== null) {
    return retryAfter;
  }

  const exponent = Math.max(0, Math.min(10, params.attemptCount - 1));
  const rawExp = Math.min(maxMs, baseMs * Math.pow(2, exponent));
  const jitterFactor = 0.75 + Math.max(0, Math.min(1, randomFn())) * 0.5;
  return Math.min(maxMs, Math.round(rawExp * jitterFactor));
}

const PRE_DELIVERY_NET_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "UNKNOWN_ERROR";
  const record = err as { code?: unknown; cause?: { code?: unknown }; name?: unknown };
  if (typeof record.code === "string" && record.code) return record.code;
  if (record.cause && typeof record.cause.code === "string" && record.cause.code) {
    return record.cause.code;
  }
  if (typeof record.name === "string" && record.name) return record.name;
  return "NETWORK_ERROR";
}

export function classifyBrevoFailure(params: {
  err?: unknown;
  httpStatus?: number;
}): ClassifiedBrevoFailure {
  if (typeof params.httpStatus === "number") {
    const status = params.httpStatus;
    if (status === 429) {
      return {
        disposition: "retry",
        failureCategory: "provider_rate_limited",
        retryable: true,
        httpStatus: status,
        errorCode: "HTTP_429",
      };
    }
    if (status >= 500 && status <= 599) {
      return {
        disposition: "retry",
        failureCategory: "provider_unavailable_5xx",
        retryable: true,
        httpStatus: status,
        errorCode: `HTTP_${status}`,
      };
    }
    return {
      disposition: "dead_letter",
      failureCategory: "provider_rejected_4xx",
      retryable: false,
      httpStatus: status,
      errorCode: `HTTP_${status}`,
    };
  }

  const code = extractErrorCode(params.err);
  if (PRE_DELIVERY_NET_CODES.has(code.toUpperCase())) {
    return {
      disposition: "retry",
      failureCategory: "provider_pre_delivery_network_error",
      retryable: true,
      errorCode: code.toUpperCase(),
    };
  }

  return {
    disposition: "delivery_unknown",
    failureCategory: "provider_ambiguous_timeout",
    retryable: false,
    errorCode: code.slice(0, 64),
  };
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86400000);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface ActiveRbiRateResult {
  ratePercent: number | null;
  effectiveFrom: string | null;
  sourceUrl: string | null;
  status: "override" | "verified" | "unavailable";
}

export function getActiveRbiRate(
  rates: RbiBankRate[],
  asOfDate: string,
  overrideRate: number | null
): ActiveRbiRateResult {
  if (overrideRate !== null && Number.isFinite(overrideRate) && overrideRate > 0) {
    return {
      ratePercent: overrideRate,
      effectiveFrom: null,
      sourceUrl: null,
      status: "override",
    };
  }
  const activeVerified = rates
    .filter(
      (r) =>
        r.verification_status === "VERIFIED" &&
        Number.isFinite(Number(r.rate_percent)) &&
        Number(r.rate_percent) > 0 &&
        r.effective_from <= asOfDate &&
        (r.effective_to === null || r.effective_to >= asOfDate)
    )
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];

  if (!activeVerified) {
    return {
      ratePercent: null,
      effectiveFrom: null,
      sourceUrl: null,
      status: "unavailable",
    };
  }

  return {
    ratePercent: Number(activeVerified.rate_percent),
    effectiveFrom: activeVerified.effective_from,
    sourceUrl: activeVerified.source_url,
    status: "verified",
  };
}

/**
 * Shared server-only durable notification retry processor (C-1 / H-1 / H-2 / M-3 / M-4).
 * - Authenticated solely by CRON_SECRET (constant-time SHA-256 comparison).
 * - Records `external_request_started_at` durably BEFORE calling Brevo so a
 *   crashed worker on ANY attempt (including the final attempt) is quarantined
 *   as `delivery_unknown` rather than resent or stuck in `processing`.
 * - Durably stores `provider_message_id` right after HTTP 201 and transitions
 *   ANY post-201 exception/failure explicitly to `delivery_unknown`.
 */
export async function processNotificationRetryBatch(
  req: Request,
  deps: RetryProcessorDeps
): Promise<HandlerResponse> {
  const logger = deps.logger ?? createDefaultLogger();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const randomFn = deps.randomFn ?? Math.random;
  const sleepMs =
    deps.sleepMs ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const token = extractBearerToken(req);
  if (!token) {
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  const cronSecret = deps.env.cronSecret?.trim();
  if (!cronSecret) {
    logger.error("retry_queue.cron_secret_unset");
    return errorResponse(500, GENERIC_ERRORS.configError);
  }

  if (!timingSafeSecretEqual(token, cronSecret)) {
    logger.warn("retry_queue.cron_unauthorized");
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  const brevoApiKey = deps.env.brevoApiKey?.trim();
  const brevoSender = deps.env.brevoSenderEmail?.trim();
  const finalRecipient = deps.env.alertRecipientEmail?.trim();

  if (!brevoApiKey || !brevoSender || !finalRecipient) {
    logger.error("retry_queue.brevo_config_missing");
    return errorResponse(500, GENERIC_ERRORS.configError);
  }

  const batchSize = Math.max(
    1,
    Math.min(MAX_RETRY_BATCH_SIZE, deps.env.batchSize ?? DEFAULT_RETRY_BATCH_SIZE)
  );
  const leaseSeconds = Math.max(
    30,
    Math.min(600, deps.env.leaseSeconds ?? DEFAULT_LEASE_SECONDS)
  );

  let claimed: RetryQueueJob[];
  try {
    claimed = await deps.repo.claimBatch({ batchSize, leaseSeconds });
  } catch {
    logger.error("retry_queue.claim_failed");
    return errorResponse(500, GENERIC_ERRORS.unexpected);
  }

  const rbiRates = claimed.length > 0 ? await deps.repo.listRbiBankRates() : [];

  let delivered = 0;
  let scheduledRetry = 0;
  let deadLettered = 0;
  let deliveryUnknown = 0;
  let superseded = 0;

  for (const job of claimed) {
    const sentCol = job.alert_tier === "5-day" ? "alert_5d_sent" : "alert_15d_sent";
    const claimCol =
      job.alert_tier === "5-day" ? "alert_5d_claimed_at" : "alert_15d_claimed_at";
    const tokenCol =
      job.alert_tier === "5-day" ? "alert_5d_claim_token" : "alert_15d_claim_token";

    let invCtx: RetryInvoiceContext | null = null;
    try {
      invCtx = await deps.repo.loadInvoiceContext({
        companyId: job.company_id,
        invoiceId: job.invoice_id,
      });
    } catch {
      const nextAttemptAtIso = new Date(
        nowMs() +
          computeBackoffDelayMs({
            attemptCount: job.attempt_count,
            nowMs: nowMs(),
            randomFn,
          })
      ).toISOString();
      await deps.repo.finalizeFailure({
        id: job.id,
        companyId: job.company_id,
        claimToken: job.worker_claim_token,
        nextStatus: job.attempt_count >= job.max_attempts ? "dead_letter" : "pending",
        nextAttemptAtIso,
        failureCategory: "db_finalize_failed",
        httpStatus: null,
        errorCode: "INVOICE_LOOKUP_FAILED",
      });
      if (job.attempt_count >= job.max_attempts) deadLettered++;
      else scheduledRetry++;
      continue;
    }

    // Re-check live eligibility: cancel cleanly (NOT dead_letter!) if settled/duplicate/sent
    if (
      !invCtx ||
      !invCtx.company ||
      (deps.authorizeRecipient &&
        !(await deps.authorizeRecipient(job.company_id, finalRecipient))) ||
      !invCtx.vendors?.is_43bh_eligible ||
      invCtx.status !== "Pending" ||
      !invCtx.final_statutory_payment_deadline ||
      isConfirmedDuplicate(invCtx) ||
      (job.alert_tier === "5-day" ? invCtx.alert_5d_sent : invCtx.alert_15d_sent)
    ) {
      await deps.repo.finalizeFailure({
        id: job.id,
        companyId: job.company_id,
        claimToken: job.worker_claim_token,
        nextStatus: "cancelled",
        nextAttemptAtIso: null,
        failureCategory: "superseded_ineligible",
        httpStatus: null,
        errorCode: "SUPERSEDED",
        cancelledReason: "superseded_ineligible",
      });
      superseded++;
      continue;
    }

    const outstandingAmount = computeInvoiceBalance({
      amount: invCtx.amount,
      status: "Pending",
      paid_amount: invCtx.paid_amount ?? 0,
    }).outstandingAmount;

    if (outstandingAmount <= 0) {
      await deps.repo.finalizeFailure({
        id: job.id,
        companyId: job.company_id,
        claimToken: job.worker_claim_token,
        nextStatus: "cancelled",
        nextAttemptAtIso: null,
        failureCategory: "superseded_zero_balance",
        httpStatus: null,
        errorCode: "ZERO_BALANCE",
        cancelledReason: "superseded_zero_balance",
      });
      superseded++;
      continue;
    }

    // Durably record external request start BEFORE invoking Brevo (H-1 / H-2)
    if (deps.repo.markRequestStarted) {
      let startRes: "updated" | "lost_ownership" = "lost_ownership";
      try {
        startRes = await deps.repo.markRequestStarted({
          id: job.id,
          companyId: job.company_id,
          claimToken: job.worker_claim_token,
          leaseSeconds,
        });
      } catch {
        logger.error("retry_queue.mark_started_failed", { jobId: job.id });
        await deps.repo
          .finalizeFailure({
            id: job.id,
            companyId: job.company_id,
            claimToken: job.worker_claim_token,
            nextStatus: job.attempt_count >= job.max_attempts ? "dead_letter" : "pending",
            nextAttemptAtIso: new Date(
              nowMs() +
                computeBackoffDelayMs({
                  attemptCount: job.attempt_count,
                  nowMs: nowMs(),
                  randomFn,
                })
            ).toISOString(),
            failureCategory: "db_finalize_failed",
            httpStatus: null,
            errorCode: "MARK_STARTED_FAILED",
          })
          .catch(() => {});
        if (job.attempt_count >= job.max_attempts) deadLettered++;
        else scheduledRetry++;
        continue;
      }
      if (startRes !== "updated") {
        logger.warn("retry_queue.mark_started_lost_ownership", { jobId: job.id });
        continue;
      }
    }

    const activeRbiRate = getActiveRbiRate(
      rbiRates,
      job.as_of_date,
      invCtx.company.rbi_bank_rate_override
    );
    const threeXRbiRate =
      activeRbiRate.ratePercent !== null
        ? Number((activeRbiRate.ratePercent * 3).toFixed(2))
        : null;
    const sec16RateLabel =
      threeXRbiRate !== null
        ? `${threeXRbiRate}% p.a.`
        : "Unavailable (no verified RBI Bank Rate)";
    const daysLeft = daysBetweenIso(
      job.as_of_date,
      invCtx.final_statutory_payment_deadline
    );
    const estimatedTaxImpact =
      Math.round(outstandingAmount * (invCtx.company.tax_slab_rate / 100) * 100) / 100;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RETRY_BREVO_TIMEOUT_MS);

    let brevoRes: Response;
    try {
      brevoRes = await fetchImpl(BREVO_ENDPOINT, {
        method: "POST",
        headers: {
          "api-key": brevoApiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
          // Correlation metadata ONLY — Brevo SMTP API does not guarantee idempotency.
          "X-ArthNex-Idempotency-Key": job.idempotency_key,
        },
        signal: controller.signal,
        body: JSON.stringify({
          sender: { name: "MSME Tax-Shield Copilot", email: brevoSender },
          to: [{ email: finalRecipient }],
          subject: `[${job.alert_tier.toUpperCase()} MSME Alert] ${invCtx.vendors.name} (${invCtx.invoice_number}) — Due ${invCtx.final_statutory_payment_deadline}`,
          htmlContent: `<p><strong>ArthNex Statutory Reminder (${escapeHtml(job.alert_tier)})</strong></p><p>Invoice: ${escapeHtml(invCtx.invoice_number)} (${escapeHtml(invCtx.vendors.name)})</p><p>Remaining Outstanding: ₹${escapeHtml(outstandingAmount.toLocaleString("en-IN"))} | Due: ${escapeHtml(invCtx.final_statutory_payment_deadline)} (${daysLeft}d)</p><p>Est. Tax Impact: ₹${escapeHtml(estimatedTaxImpact.toLocaleString("en-IN"))} | Sec. 16 Rate: ${escapeHtml(sec16RateLabel)}</p>`,
        }),
      });
    } catch (err) {
      const classified = classifyBrevoFailure({ err });
      const exhausted =
        classified.disposition === "retry" && job.attempt_count >= job.max_attempts;
      const nextStatus =
        classified.disposition === "delivery_unknown"
          ? "delivery_unknown"
          : exhausted || classified.disposition === "dead_letter"
            ? "dead_letter"
            : "pending";
      const nextAttemptAtIso =
        nextStatus === "pending"
          ? new Date(
              nowMs() +
                computeBackoffDelayMs({
                  attemptCount: job.attempt_count,
                  nowMs: nowMs(),
                  randomFn,
                })
            ).toISOString()
          : null;

      await deps.repo
        .finalizeFailure({
          id: job.id,
          companyId: job.company_id,
          claimToken: job.worker_claim_token,
          nextStatus,
          nextAttemptAtIso,
          failureCategory: classified.failureCategory,
          httpStatus: null,
          errorCode: classified.errorCode,
        })
        .catch(() => {
          logger.error("retry_queue.finalize_failure_exception", { jobId: job.id });
        });

      if (nextStatus === "delivery_unknown") deliveryUnknown++;
      else if (nextStatus === "dead_letter") deadLettered++;
      else scheduledRetry++;
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (brevoRes.status !== 201) {
      const classified = classifyBrevoFailure({ httpStatus: brevoRes.status });
      const exhausted =
        classified.disposition === "retry" && job.attempt_count >= job.max_attempts;
      const nextStatus =
        exhausted || classified.disposition === "dead_letter" ? "dead_letter" : "pending";
      const nextAttemptAtIso =
        nextStatus === "pending"
          ? new Date(
              nowMs() +
                computeBackoffDelayMs({
                  attemptCount: job.attempt_count,
                  retryAfterHeader: brevoRes.headers.get("retry-after"),
                  nowMs: nowMs(),
                  randomFn,
                })
            ).toISOString()
          : null;

      await deps.repo
        .finalizeFailure({
          id: job.id,
          companyId: job.company_id,
          claimToken: job.worker_claim_token,
          nextStatus,
          nextAttemptAtIso,
          failureCategory: classified.failureCategory,
          httpStatus: brevoRes.status,
          errorCode: classified.errorCode,
        })
        .catch(() => {
          logger.error("retry_queue.finalize_http_failure_exception", {
            jobId: job.id,
          });
        });

      if (nextStatus === "dead_letter") deadLettered++;
      else scheduledRetry++;
      continue;
    }

    // Brevo accepted (HTTP 201). NEVER resend Brevo on ANY subsequent error.
    let messageId: string | null = null;
    try {
      const data = (await brevoRes.json().catch(() => ({}))) as { messageId?: string };
      messageId = typeof data.messageId === "string" ? data.messageId : null;

      if (deps.repo.markProviderAccepted) {
        await deps.repo
          .markProviderAccepted({
            id: job.id,
            companyId: job.company_id,
            claimToken: job.worker_claim_token,
            messageId,
          })
          .catch(() => {
            logger.warn("retry_queue.mark_accepted_failed", {
              jobId: job.id,
              messageId,
            });
          });
      }

      let invMarkRes: "updated" | "db_error" = "db_error";
      for (let i = 0; i <= FINALIZE_BACKOFF_MS.length; i++) {
        try {
          invMarkRes = await deps.repo.markInvoiceAlertSentDirect({
            companyId: job.company_id,
            invoiceId: job.invoice_id,
            sentCol,
            claimCol,
            tokenCol,
          });
        } catch {
          invMarkRes = "db_error";
        }
        if (invMarkRes === "updated") break;
        if (i < FINALIZE_BACKOFF_MS.length) {
          await sleepMs(FINALIZE_BACKOFF_MS[i]);
        }
      }

      if (invMarkRes === "db_error") {
        await deps.repo
          .finalizeFailure({
            id: job.id,
            companyId: job.company_id,
            claimToken: job.worker_claim_token,
            nextStatus: "delivery_unknown",
            nextAttemptAtIso: null,
            failureCategory: "db_finalize_failed",
            httpStatus: 201,
            errorCode: "POST_201_DB_FINALIZE_FAILED",
            providerMessageId: messageId,
          })
          .catch(() => {});
        deliveryUnknown++;
        continue;
      }

      const finRes = await deps.repo.finalizeDelivered({
        id: job.id,
        companyId: job.company_id,
        claimToken: job.worker_claim_token,
        messageId,
      });
      if (finRes === "updated") {
        logger.info("retry_queue.delivered", {
          jobId: job.id,
          alertId: job.invoice_id,
          tier: job.alert_tier,
          messageId,
          recipientEmail: maskEmail(finalRecipient),
        });
        delivered++;
      } else {
        logger.warn("retry_queue.delivered_lost_ownership", {
          jobId: job.id,
          alertId: job.invoice_id,
          tier: job.alert_tier,
          messageId,
        });
        await deps.repo
          .finalizeFailure({
            id: job.id,
            companyId: job.company_id,
            claimToken: job.worker_claim_token,
            nextStatus: "delivery_unknown",
            nextAttemptAtIso: null,
            failureCategory: "uncertain_ownership_lost",
            httpStatus: 201,
            errorCode: "POST_201_OWNERSHIP_LOST",
            providerMessageId: messageId,
          })
          .catch(() => {});
        deliveryUnknown++;
      }
    } catch {
      logger.error("retry_queue.post_201_exception", {
        jobId: job.id,
        alertId: job.invoice_id,
        tier: job.alert_tier,
        messageId,
      });
      // Always attempt explicit delivery_unknown transition so job never stays 'processing' (H-2)
      await deps.repo
        .finalizeFailure({
          id: job.id,
          companyId: job.company_id,
          claimToken: job.worker_claim_token,
          nextStatus: "delivery_unknown",
          nextAttemptAtIso: null,
          failureCategory: "db_finalize_failed",
          httpStatus: 201,
          errorCode: "POST_201_EXCEPTION",
          providerMessageId: messageId,
        })
        .catch(() => {});
      deliveryUnknown++;
    }
  }

  let metrics: NotificationQueueMetrics | null = null;
  try {
    metrics = await deps.repo.getMetrics();
  } catch {
    logger.warn("retry_queue.metrics_failed");
  }

  return {
    status: 200,
    body: {
      claimedCount: claimed.length,
      deliveredCount: delivered,
      scheduledRetryCount: scheduledRetry,
      deadLetterCount: deadLettered,
      deliveryUnknownCount: deliveryUnknown,
      supersededCount: superseded,
      metrics,
    },
  };
}
