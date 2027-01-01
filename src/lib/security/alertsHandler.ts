import { isConfirmedDuplicate } from "../invoicePolicy.ts";
import { computeInvoiceBalance } from "../paymentLedger.ts";
import {
  type AsyncRateLimiter,
  checkRateLimit,
  getClientIp,
  isSameOriginRequest,
} from "../rateLimit.ts";
import { normalizeDateToIso } from "../ruleParser.ts";
import type { DuplicateStatus, RbiBankRate, TaxRegime } from "../types.ts";
import {
  type AuthVerifier,
  extractBearerToken,
  isValidUuid,
  parseJsonBodyWithLimit,
  timingSafeSecretEqual,
  verifySupabaseUserToken,
} from "./auth.ts";
import {
  buildAlertIdempotencyKey,
  classifyBrevoFailure,
  computeBackoffDelayMs,
} from "./retryQueue.ts";
import {
  createDefaultLogger,
  errorResponse,
  GENERIC_ERRORS,
  type HandlerResponse,
  maskEmail,
  type SecurityLogger,
} from "./errors.ts";

export const ALERTS_RATE_LIMIT_MAX = 10;
export const ALERTS_RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_ALERTS_BODY_BYTES = 16 * 1024; // 16 KB JSON envelope cap

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";

export interface AlertInvoiceRow {
  id: string;
  company_id: string;
  invoice_number: string;
  amount: number;
  paid_amount?: number;
  duplicate_status?: DuplicateStatus;
  final_statutory_payment_deadline: string;
  rule_applied_note: string | null;
  status: string;
  alert_15d_sent: boolean;
  alert_15d_claimed_at: string | null;
  alert_5d_sent: boolean;
  alert_5d_claimed_at: string | null;
  vendors: {
    name: string;
    udyam_number: string | null;
    is_43bh_eligible: boolean;
  } | null;
}

export interface AlertCompanyRow {
  id: string;
  owner_id: string | null;
  is_sandbox: boolean;
  name: string;
  tax_regime: TaxRegime;
  tax_slab_rate: number;
  rbi_bank_rate_override: number | null;
}

export type AlertClaimResult =
  boolean | { status: "claimed" } | { status: "conflict" } | { status: "db_error" };

export type AlertClaimFinalizeResult =
  { status: "updated" } | { status: "lost_ownership" } | { status: "db_error" };

export type AlertClaimReleaseResult =
  { status: "released" } | { status: "lost_ownership" } | { status: "db_error" };

function normalizeClaimResult(
  raw: AlertClaimResult
): "claimed" | "conflict" | "db_error" {
  if (typeof raw === "boolean") return raw ? "claimed" : "conflict";
  return raw.status;
}

export interface AlertsRepository {
  findOwnedCompany(companyId: string, userId: string): Promise<AlertCompanyRow | null>;
  listProductionCompanies(): Promise<AlertCompanyRow[]>;
  listRbiBankRates(): Promise<RbiBankRate[]>;
  listPendingInvoices(companyId: string): Promise<AlertInvoiceRow[]>;
  claimInvoiceAlert(params: {
    companyId?: string;
    invoiceId: string;
    sentCol: "alert_5d_sent" | "alert_15d_sent";
    claimCol: "alert_5d_claimed_at" | "alert_15d_claimed_at";
    tokenCol: "alert_5d_claim_token" | "alert_15d_claim_token";
    claimToken: string;
    claimNowIso: string;
    staleClaimCutoffIso: string;
  }): Promise<AlertClaimResult>;
  markInvoiceAlertSent(params: {
    companyId?: string;
    invoiceId: string;
    sentCol: "alert_5d_sent" | "alert_15d_sent";
    claimCol?: "alert_5d_claimed_at" | "alert_15d_claimed_at";
    tokenCol: "alert_5d_claim_token" | "alert_15d_claim_token";
    claimToken: string;
  }): Promise<AlertClaimFinalizeResult>;
  releaseInvoiceAlertClaim(params: {
    companyId?: string;
    invoiceId: string;
    sentCol: "alert_5d_sent" | "alert_15d_sent";
    claimCol: "alert_5d_claimed_at" | "alert_15d_claimed_at";
    tokenCol: "alert_5d_claim_token" | "alert_15d_claim_token";
    claimToken: string;
  }): Promise<AlertClaimReleaseResult>;
  listProductionCompaniesPage?(params: {
    afterCreatedAt: string | null;
    afterId: string | null;
    pageSize: number;
  }): Promise<Array<AlertCompanyRow & { created_at?: string }>>;
  reserveDelivery?(params: {
    idempotencyKey: string;
    companyId: string;
    invoiceId: string;
    notificationType: "msme_deadline_alert_15d" | "msme_deadline_alert_5d";
    alertTier: "5-day" | "15-day";
    asOfDate: string;
    maxAttempts?: number;
    leaseSeconds?: number;
  }): Promise<{
    outcome: string;
    id: string;
    attempt_count: number;
    max_attempts: number;
    worker_claim_token: string | null;
  }>;
  markRequestStarted?(params: {
    id: string;
    companyId: string;
    claimToken: string;
  }): Promise<"updated" | "lost_ownership">;
  markProviderAccepted?(params: {
    id: string;
    companyId: string;
    claimToken: string;
    messageId: string | null;
  }): Promise<"updated" | "lost_ownership">;
  finalizeDeliveryDelivered?(params: {
    id: string;
    companyId: string;
    claimToken: string;
    messageId: string | null;
  }): Promise<"updated" | "lost_ownership">;
  finalizeDeliveryFailure?(params: {
    id: string;
    companyId: string;
    claimToken: string;
    nextStatus: "pending" | "dead_letter" | "delivery_unknown" | "cancelled";
    nextAttemptAtIso: string | null;
    failureCategory: string;
    httpStatus: number | null;
    errorCode: string;
    cancelledReason?: string | null;
    providerMessageId?: string | null;
  }): Promise<"updated" | "lost_ownership">;
  enqueueRetry?(params: {
    idempotencyKey: string;
    companyId: string;
    invoiceId: string;
    notificationType: "msme_deadline_alert_15d" | "msme_deadline_alert_5d";
    alertTier: "5-day" | "15-day";
    asOfDate: string;
    initialStatus: "pending" | "delivery_unknown" | "dead_letter";
    nextAttemptAtIso: string;
    failureCategory: string;
    httpStatus: number | null;
    errorCode: string;
  }): Promise<void>;
}

export interface AlertsHandlerDeps {
  authorizeRecipient?: (companyId: string, email: string) => Promise<boolean>;
  authVerifier: AuthVerifier;
  repo: AlertsRepository;
  env: {
    cronSecret?: string;
    brevoApiKey?: string;
    brevoSenderEmail?: string;
    alertRecipientEmail?: string;
  };
  fetchImpl?: typeof fetch;
  logger?: SecurityLogger;
  nowMs?: () => number;
  rateLimiter?: typeof checkRateLimit;
  asyncRateLimiter?: AsyncRateLimiter;
  generateClaimToken?: () => string;
  sleepMs?: (ms: number) => Promise<void>;
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86400000);
}

function formatInr(amount: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function buildAlertEmailHtml(params: {
  company: AlertCompanyRow;
  invoice: AlertInvoiceRow;
  outstandingAmount: number;
  tier: "5-day" | "15-day";
  daysLeft: number;
  estimatedTaxImpact: number;
  threeXRbiRate: number | null;
}): string {
  const regimeLabel =
    params.company.tax_regime === "ITA_1961_43BH"
      ? "Income-tax Act, 1961 — Sec. 43B(h)"
      : "Income-tax Act, 2025 — Sec. 37(2)(g) & Sec. 37(3)";

  const urgencyColor = params.tier === "5-day" ? "#DF1B41" : "#D97706";
  const urgencyLabel =
    params.daysLeft < 0
      ? `OVERDUE by ${Math.abs(params.daysLeft)} day(s)`
      : `Due in ${params.daysLeft} day(s)`;

  return `
  <div style="font-family:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#F6F9FC;padding:24px;color:#0A2540;">
    <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E3E8EE;border-radius:8px;padding:24px;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#635BFF;">
        MSME Tax-Shield Copilot • ${escapeHtml(params.tier.toUpperCase())} Statutory Alert
      </div>
      <h2 style="margin:8px 0 4px;font-size:18px;color:#0A2540;">
        ${escapeHtml(params.invoice.vendors?.name ?? "MSE Supplier")} (${escapeHtml(params.invoice.invoice_number)})
      </h2>
      <p style="margin:0 0 16px;font-size:13px;color:#425466;">
        Company: <strong>${escapeHtml(params.company.name)}</strong> •
        <span style="color:${urgencyColor};font-weight:600;">${escapeHtml(urgencyLabel)}</span>
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;border-top:1px solid #E3E8EE;">
        <tr>
          <td style="padding:10px 0;color:#425466;border-bottom:1px solid #E3E8EE;">Remaining Balance Due</td>
          <td style="padding:10px 0;text-align:right;font-weight:600;border-bottom:1px solid #E3E8EE;">${escapeHtml(formatInr(params.outstandingAmount))}</td>
        </tr>
        <tr>
          <td style="padding:10px 0;color:#425466;border-bottom:1px solid #E3E8EE;">Final Statutory Payment Deadline</td>
          <td style="padding:10px 0;text-align:right;font-weight:600;border-bottom:1px solid #E3E8EE;">${escapeHtml(params.invoice.final_statutory_payment_deadline)}</td>
        </tr>
        <tr>
          <td style="padding:10px 0;color:#425466;border-bottom:1px solid #E3E8EE;">Sec. 15 Rule Applied</td>
          <td style="padding:10px 0;text-align:right;border-bottom:1px solid #E3E8EE;">${escapeHtml(params.invoice.rule_applied_note ?? "Sec. 15 Statutory Cap")}</td>
        </tr>
        <tr>
          <td style="padding:10px 0;color:#425466;border-bottom:1px solid #E3E8EE;">Active Tax Provision</td>
          <td style="padding:10px 0;text-align:right;border-bottom:1px solid #E3E8EE;">${escapeHtml(regimeLabel)}</td>
        </tr>
        <tr>
          <td style="padding:10px 0;color:#425466;border-bottom:1px solid #E3E8EE;">Estimated Tax Impact (Timing Deferral)</td>
          <td style="padding:10px 0;text-align:right;font-weight:600;color:#DF1B41;border-bottom:1px solid #E3E8EE;">${escapeHtml(formatInr(params.estimatedTaxImpact))}</td>
        </tr>
        <tr>
          <td style="padding:10px 0;color:#425466;">Sec. 16 Delayed-Payment Rate (3× RBI Bank Rate)</td>
          <td style="padding:10px 0;text-align:right;font-weight:600;">${
            params.threeXRbiRate !== null
              ? `${params.threeXRbiRate.toFixed(2)}% p.a. (monthly rests)`
              : "Unavailable (no verified RBI Bank Rate configured)"
          }</td>
        </tr>
      </table>
      <p style="margin:16px 0 0;font-size:11px;color:#697386;line-height:1.5;">
        Automated compliance estimate. Sec. 16 compound interest is disallowed for income-tax deduction under Sec. 23 of the MSMED Act, 2006. Verify Udyam portal certificate before settlement.
      </p>
    </div>
  </div>`;
}

async function processAlertBatch(params: {
  targetCompanies: AlertCompanyRow[];
  asOfDate: string;
  deps: AlertsHandlerDeps;
  logger: SecurityLogger;
  callerType: "cron" | "user";
}): Promise<HandlerResponse> {
  const { targetCompanies, asOfDate, deps, logger, callerType } = params;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const generateClaimToken = deps.generateClaimToken ?? (() => crypto.randomUUID());
  const sleepMs =
    deps.sleepMs ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const FINALIZE_BACKOFF_MS = [100, 250];

  const brevoApiKey = deps.env.brevoApiKey?.trim();
  const brevoSender = deps.env.brevoSenderEmail?.trim();
  const finalRecipient = deps.env.alertRecipientEmail?.trim() ?? "";

  if (!EMAIL_REGEX.test(finalRecipient)) {
    logger.error("alerts.invalid_recipient_config", { callerType });
    return errorResponse(500, GENERIC_ERRORS.configError);
  }

  if (!brevoApiKey || !brevoSender || !EMAIL_REGEX.test(brevoSender)) {
    logger.error("alerts.invalid_brevo_config", { callerType });
    return errorResponse(500, GENERIC_ERRORS.configError);
  }

  const rbiRates = await deps.repo.listRbiBankRates();
  const claimNowIso = new Date(nowMs()).toISOString();
  const staleClaimCutoffIso = new Date(nowMs() - 2 * 60 * 1000).toISOString();

  const sent: Array<{
    invoiceNumber: string;
    tier: "5-day" | "15-day";
    messageId?: string;
  }> = [];
  const skipped: Array<{ invoiceNumber: string; reason: string }> = [];
  const failed: Array<{
    invoiceNumber: string;
    tier: "5-day" | "15-day";
    outcome?:
      | "delivery_failed"
      | "db_finalize_failed"
      | "uncertain_ownership_lost"
      | "queue_reservation_failed";
    failureCategory?:
      | "provider_timeout"
      | "provider_network_error"
      | "provider_rejected_4xx"
      | "provider_rate_limited"
      | "provider_unavailable_5xx"
      | "db_finalize_failed"
      | "uncertain_ownership_lost"
      | "queue_reservation_failed";
    retryable?: boolean;
    httpStatus?: number;
    messageId?: string;
    error: string;
  }> = [];

  for (const company of targetCompanies) {
    if (
      deps.authorizeRecipient &&
      !(await deps.authorizeRecipient(company.id, finalRecipient))
    )
      return errorResponse(403, GENERIC_ERRORS.configError);
    const activeRbiRate = getActiveRbiRate(
      rbiRates,
      asOfDate,
      company.rbi_bank_rate_override
    );
    const threeXRbiRate =
      activeRbiRate.ratePercent !== null
        ? Number((activeRbiRate.ratePercent * 3).toFixed(2))
        : null;

    let invoices: AlertInvoiceRow[];
    try {
      invoices = await deps.repo.listPendingInvoices(company.id);
    } catch {
      logger.error("alerts.list_invoices_failed", {
        callerType,
        companyId: company.id,
      });
      continue;
    }

    for (const inv of invoices) {
      if (!inv.vendors?.is_43bh_eligible) {
        continue;
      }

      if (isConfirmedDuplicate(inv)) {
        skipped.push({
          invoiceNumber: inv.invoice_number,
          reason: "Confirmed duplicate excluded from statutory alerts",
        });
        continue;
      }

      const outstandingAmount = computeInvoiceBalance({
        amount: inv.amount,
        status: inv.status === "Paid" ? "Paid" : "Pending",
        paid_amount: inv.paid_amount ?? 0,
      }).outstandingAmount;

      if (outstandingAmount <= 0) {
        skipped.push({
          invoiceNumber: inv.invoice_number,
          reason: "Zero remaining balance due",
        });
        continue;
      }

      const daysLeft = daysBetweenIso(asOfDate, inv.final_statutory_payment_deadline);

      let tier: "5-day" | "15-day" | null = null;
      if (daysLeft <= 5 && !inv.alert_5d_sent) {
        tier = "5-day";
      } else if (daysLeft > 5 && daysLeft <= 15 && !inv.alert_15d_sent) {
        tier = "15-day";
      }

      if (!tier) {
        skipped.push({
          invoiceNumber: inv.invoice_number,
          reason:
            daysLeft > 15
              ? `Outside 15-day alert window (${daysLeft}d remaining)`
              : "Alert already sent for active tier",
        });
        continue;
      }

      const sentCol = tier === "5-day" ? "alert_5d_sent" : "alert_15d_sent";
      const claimCol = tier === "5-day" ? "alert_5d_claimed_at" : "alert_15d_claimed_at";
      const tokenCol =
        tier === "5-day" ? "alert_5d_claim_token" : "alert_15d_claim_token";
      const idempotencyKey = buildAlertIdempotencyKey({
        companyId: company.id,
        invoiceId: inv.id,
        tier,
      });
      const notifType =
        tier === "5-day" ? "msme_deadline_alert_5d" : "msme_deadline_alert_15d";

      // C-1: Single authoritative durable reservation FIRST before any email send.
      let reservedJobId: string | null = null;
      let reservedToken: string | null = null;
      let reservedAttemptCount = 1;
      let reservedMaxAttempts = 5;

      if (deps.repo.reserveDelivery) {
        let reservation: Awaited<
          ReturnType<NonNullable<AlertsRepository["reserveDelivery"]>>
        >;
        try {
          reservation = await deps.repo.reserveDelivery({
            idempotencyKey,
            companyId: company.id,
            invoiceId: inv.id,
            notificationType: notifType,
            alertTier: tier,
            asOfDate,
          });
        } catch {
          logger.error("alerts.queue_reservation_failed", {
            callerType,
            alertId: inv.id,
            tier,
          });
          failed.push({
            invoiceNumber: inv.invoice_number,
            tier,
            outcome: "queue_reservation_failed",
            failureCategory: "queue_reservation_failed",
            retryable: true,
            error: GENERIC_ERRORS.queueReservationFailed,
          });
          continue;
        }

        if (reservation.outcome !== "claimed" || !reservation.worker_claim_token) {
          skipped.push({
            invoiceNumber: inv.invoice_number,
            reason: `Notification already in durable state (${reservation.outcome})`,
          });
          continue;
        }

        reservedJobId = reservation.id;
        reservedToken = reservation.worker_claim_token;
        reservedAttemptCount = reservation.attempt_count;
        reservedMaxAttempts = reservation.max_attempts;
      }

      const claimToken = reservedToken ?? generateClaimToken();

      let claimOutcome: "claimed" | "conflict" | "db_error" = "db_error";
      try {
        claimOutcome = normalizeClaimResult(
          await deps.repo.claimInvoiceAlert({
            companyId: company.id,
            invoiceId: inv.id,
            sentCol,
            claimCol,
            tokenCol,
            claimToken,
            claimNowIso,
            staleClaimCutoffIso,
          })
        );
      } catch {
        claimOutcome = "db_error";
      }

      if (claimOutcome === "db_error") {
        // A1: Never permanently cancel a queue row on transient DB error; keep retryable!
        logger.error("alerts.invoice_claim_db_error", {
          callerType,
          alertId: inv.id,
          tier,
        });
        if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
          const retryStatus =
            reservedAttemptCount >= reservedMaxAttempts ? "dead_letter" : "pending";
          const nextAttemptAtIso =
            retryStatus === "pending"
              ? new Date(
                  nowMs() +
                    computeBackoffDelayMs({
                      attemptCount: reservedAttemptCount,
                      nowMs: nowMs(),
                    })
                ).toISOString()
              : null;
          await deps.repo
            .finalizeDeliveryFailure({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              nextStatus: retryStatus,
              nextAttemptAtIso,
              failureCategory: "invoice_claim_db_error",
              httpStatus: null,
              errorCode: "INVOICE_CLAIM_DB_ERROR",
            })
            .catch(() => {
              logger.error("alerts.invoice_claim_retry_finalize_failed", {
                callerType,
                alertId: inv.id,
                tier,
              });
            });
        }
        failed.push({
          invoiceNumber: inv.invoice_number,
          tier,
          outcome: "queue_reservation_failed",
          failureCategory: "queue_reservation_failed",
          retryable: true,
          error: GENERIC_ERRORS.queueReservationFailed,
        });
        continue;
      }

      if (claimOutcome === "conflict") {
        if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
          try {
            const cancelRes = await deps.repo.finalizeDeliveryFailure({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              nextStatus: "cancelled",
              nextAttemptAtIso: null,
              failureCategory: "invoice_claim_conflict",
              httpStatus: null,
              errorCode: "INVOICE_CLAIM_CONFLICT",
              cancelledReason: "invoice_claim_conflict",
            });
            if (cancelRes !== "updated") {
              logger.warn("alerts.cancel_conflict_lost_ownership", {
                callerType,
                alertId: inv.id,
                tier,
              });
            }
          } catch {
            logger.error("alerts.cancel_conflict_failed", {
              callerType,
              alertId: inv.id,
              tier,
            });
          }
        }
        skipped.push({
          invoiceNumber: inv.invoice_number,
          reason: "Already claimed or sent by concurrent worker",
        });
        continue;
      }

      // H-1: Record external request start durably BEFORE calling Brevo
      if (reservedJobId && reservedToken && deps.repo.markRequestStarted) {
        try {
          const started = await deps.repo.markRequestStarted({
            id: reservedJobId,
            companyId: company.id,
            claimToken: reservedToken,
          });
          if (started !== "updated") {
            await deps.repo.releaseInvoiceAlertClaim({
              companyId: company.id,
              invoiceId: inv.id,
              sentCol,
              claimCol,
              tokenCol,
              claimToken,
            });
            skipped.push({
              invoiceNumber: inv.invoice_number,
              reason: "Reservation ownership lost prior to external send",
            });
            continue;
          }
        } catch {
          await deps.repo.releaseInvoiceAlertClaim({
            companyId: company.id,
            invoiceId: inv.id,
            sentCol,
            claimCol,
            tokenCol,
            claimToken,
          });
          // A4: Move reservation back to retryable pending/dead_letter rather than stranding in processing
          if (deps.repo.finalizeDeliveryFailure) {
            const nextStatus =
              reservedAttemptCount >= reservedMaxAttempts ? "dead_letter" : "pending";
            await deps.repo
              .finalizeDeliveryFailure({
                id: reservedJobId,
                companyId: company.id,
                claimToken: reservedToken,
                nextStatus,
                nextAttemptAtIso:
                  nextStatus === "pending"
                    ? new Date(
                        nowMs() +
                          computeBackoffDelayMs({
                            attemptCount: reservedAttemptCount,
                            nowMs: nowMs(),
                          })
                      ).toISOString()
                    : null,
                failureCategory: "mark_started_failed",
                httpStatus: null,
                errorCode: "MARK_STARTED_FAILED",
              })
              .catch(() => {
                logger.error("alerts.mark_started_revert_failed", {
                  callerType,
                  alertId: inv.id,
                  tier,
                });
              });
          }
          failed.push({
            invoiceNumber: inv.invoice_number,
            tier,
            outcome: "queue_reservation_failed",
            failureCategory: "queue_reservation_failed",
            retryable: true,
            error: GENERIC_ERRORS.queueReservationFailed,
          });
          continue;
        }
      }

      const estimatedTaxImpact =
        Math.round(outstandingAmount * (company.tax_slab_rate / 100) * 100) / 100;

      const htmlContent = buildAlertEmailHtml({
        company,
        invoice: inv,
        outstandingAmount,
        tier,
        daysLeft,
        estimatedTaxImpact,
        threeXRbiRate,
      });

      const brevoController = new AbortController();
      const brevoTimer = setTimeout(() => brevoController.abort(), 8000);

      let brevoRes: Response;
      try {
        brevoRes = await fetchImpl(BREVO_ENDPOINT, {
          method: "POST",
          headers: {
            "api-key": brevoApiKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          signal: brevoController.signal,
          body: JSON.stringify({
            sender: {
              name: "MSME Tax-Shield Copilot",
              email: brevoSender,
            },
            to: [{ email: finalRecipient }],
            subject: `[${tier.toUpperCase()} MSME Alert] ${inv.vendors.name} (${inv.invoice_number}) — Due ${inv.final_statutory_payment_deadline}`,
            htmlContent,
          }),
        });
      } catch (err) {
        const classified = classifyBrevoFailure({ err });
        const isTimeout = err instanceof Error && err.name === "AbortError";
        logger.error("alerts.brevo_network_error", {
          callerType,
          alertId: inv.id,
          tier,
          failureCategory: classified.failureCategory,
          errorCategory: err instanceof Error ? err.name : "BrevoNetworkError",
        });
        // A4: Do NOT release invoice claim on ambiguous timeout/network outcomes
        // so automatic duplicate resends cannot occur while delivery is uncertain.
        if (classified.disposition !== "delivery_unknown") {
          const releaseRes = await deps.repo.releaseInvoiceAlertClaim({
            companyId: company.id,
            invoiceId: inv.id,
            sentCol,
            claimCol,
            tokenCol,
            claimToken,
          });
          if (releaseRes.status === "lost_ownership") {
            logger.warn("alerts.release_claim_lost_ownership", {
              callerType,
              alertId: inv.id,
              tier,
            });
          } else if (releaseRes.status === "db_error") {
            logger.error("alerts.release_claim_failed", {
              callerType,
              alertId: inv.id,
              tier,
              errorCategory: "DatabaseUpdateError",
            });
          }
        }

        const nextStatus =
          classified.disposition === "delivery_unknown"
            ? "delivery_unknown"
            : reservedAttemptCount >= reservedMaxAttempts
              ? "dead_letter"
              : "pending";
        const nextAttemptAtIso =
          nextStatus === "pending"
            ? new Date(
                nowMs() +
                  computeBackoffDelayMs({
                    attemptCount: reservedAttemptCount,
                    nowMs: nowMs(),
                  })
              ).toISOString()
            : null;

        let queuePersistFailed = false;
        if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
          try {
            const qRes = await deps.repo.finalizeDeliveryFailure({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              nextStatus,
              nextAttemptAtIso,
              failureCategory: classified.failureCategory,
              httpStatus: null,
              errorCode: classified.errorCode,
            });
            if (qRes !== "updated") queuePersistFailed = true;
          } catch {
            queuePersistFailed = true;
            logger.error("alerts.finalize_queue_failure_error", {
              callerType,
              alertId: inv.id,
              tier,
            });
          }
        } else if (deps.repo.enqueueRetry) {
          try {
            await deps.repo.enqueueRetry({
              idempotencyKey,
              companyId: company.id,
              invoiceId: inv.id,
              notificationType: notifType,
              alertTier: tier,
              asOfDate,
              initialStatus:
                classified.disposition === "delivery_unknown"
                  ? "delivery_unknown"
                  : "pending",
              nextAttemptAtIso:
                nextAttemptAtIso ??
                new Date(
                  nowMs() + computeBackoffDelayMs({ attemptCount: 1, nowMs: nowMs() })
                ).toISOString(),
              failureCategory: classified.failureCategory,
              httpStatus: null,
              errorCode: classified.errorCode,
            });
          } catch {
            queuePersistFailed = true;
            logger.error("alerts.enqueue_retry_failed", {
              callerType,
              alertId: inv.id,
              tier,
            });
          }
        }

        failed.push({
          invoiceNumber: inv.invoice_number,
          tier,
          outcome: queuePersistFailed
            ? "queue_reservation_failed"
            : classified.disposition === "delivery_unknown"
              ? "uncertain_ownership_lost"
              : "delivery_failed",
          failureCategory: queuePersistFailed
            ? "queue_reservation_failed"
            : isTimeout
              ? "provider_timeout"
              : "provider_network_error",
          retryable: classified.retryable,
          error: queuePersistFailed
            ? GENERIC_ERRORS.queueReservationFailed
            : GENERIC_ERRORS.emailDeliveryFailed,
        });
        continue;
      } finally {
        clearTimeout(brevoTimer);
      }

      if (brevoRes.status !== 201) {
        const status = brevoRes.status;
        const classified = classifyBrevoFailure({ httpStatus: status });
        const isRateLimited = status === 429;
        const isServerError = status >= 500;
        const failureCategory = isRateLimited
          ? "provider_rate_limited"
          : isServerError
            ? "provider_unavailable_5xx"
            : "provider_rejected_4xx";
        const retryable = isRateLimited || isServerError;
        logger.warn("alerts.brevo_http_error", {
          callerType,
          alertId: inv.id,
          tier,
          status,
          failureCategory,
          retryable,
          errorCategory: "BrevoHttpError",
        });
        // A4: Do NOT release invoice claim on ambiguous timeout/network outcomes
        // so automatic duplicate resends cannot occur while delivery is uncertain.
        if (classified.disposition !== "delivery_unknown") {
          const releaseRes = await deps.repo.releaseInvoiceAlertClaim({
            companyId: company.id,
            invoiceId: inv.id,
            sentCol,
            claimCol,
            tokenCol,
            claimToken,
          });
          if (releaseRes.status === "lost_ownership") {
            logger.warn("alerts.release_claim_lost_ownership", {
              callerType,
              alertId: inv.id,
              tier,
            });
          } else if (releaseRes.status === "db_error") {
            logger.error("alerts.release_claim_failed", {
              callerType,
              alertId: inv.id,
              tier,
              errorCategory: "DatabaseUpdateError",
            });
          }
        }

        const nextStatus =
          !retryable || reservedAttemptCount >= reservedMaxAttempts
            ? "dead_letter"
            : "pending";
        const nextAttemptAtIso =
          nextStatus === "pending"
            ? new Date(
                nowMs() +
                  computeBackoffDelayMs({
                    attemptCount: reservedAttemptCount,
                    retryAfterHeader: brevoRes.headers.get("retry-after"),
                    nowMs: nowMs(),
                  })
              ).toISOString()
            : null;

        let queuePersistFailed = false;
        if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
          try {
            const qRes = await deps.repo.finalizeDeliveryFailure({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              nextStatus,
              nextAttemptAtIso,
              failureCategory,
              httpStatus: status,
              errorCode: classified.errorCode,
            });
            if (qRes !== "updated") queuePersistFailed = true;
          } catch {
            queuePersistFailed = true;
            logger.error("alerts.finalize_queue_http_failure_error", {
              callerType,
              alertId: inv.id,
              tier,
            });
          }
        } else if (deps.repo.enqueueRetry && retryable) {
          try {
            await deps.repo.enqueueRetry({
              idempotencyKey,
              companyId: company.id,
              invoiceId: inv.id,
              notificationType: notifType,
              alertTier: tier,
              asOfDate,
              initialStatus: "pending",
              nextAttemptAtIso:
                nextAttemptAtIso ??
                new Date(
                  nowMs() +
                    computeBackoffDelayMs({
                      attemptCount: 1,
                      retryAfterHeader: brevoRes.headers.get("retry-after"),
                      nowMs: nowMs(),
                    })
                ).toISOString(),
              failureCategory,
              httpStatus: status,
              errorCode: classified.errorCode,
            });
          } catch {
            queuePersistFailed = true;
            logger.error("alerts.enqueue_retry_failed", {
              callerType,
              alertId: inv.id,
              tier,
            });
          }
        }

        failed.push({
          invoiceNumber: inv.invoice_number,
          tier,
          outcome: queuePersistFailed ? "queue_reservation_failed" : "delivery_failed",
          failureCategory: queuePersistFailed
            ? "queue_reservation_failed"
            : failureCategory,
          retryable,
          httpStatus: status,
          error: queuePersistFailed
            ? GENERIC_ERRORS.queueReservationFailed
            : GENERIC_ERRORS.emailDeliveryFailed,
        });
        continue;
      }

      // Brevo accepted the email (HTTP 201). Never release the claim on any subsequent error.
      let messageId: string | undefined;
      try {
        const brevoData = (await brevoRes.json().catch(() => ({}))) as {
          messageId?: string;
        };
        messageId = brevoData.messageId;
        logger.info("alerts.brevo_sent", {
          callerType,
          alertId: inv.id,
          tier,
          messageId: messageId ?? null,
          recipientEmail: maskEmail(finalRecipient),
        });

        // H-1 / A4: Durably persist provider acceptance evidence immediately
        if (reservedJobId && reservedToken && deps.repo.markProviderAccepted) {
          try {
            const accRes = await deps.repo.markProviderAccepted({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              messageId: messageId ?? null,
            });
            if (accRes !== "updated") {
              logger.warn("alerts.mark_accepted_lost_ownership", {
                callerType,
                alertId: inv.id,
                tier,
                messageId: messageId ?? null,
              });
            }
          } catch {
            logger.error("alerts.mark_accepted_failed", {
              callerType,
              alertId: inv.id,
              tier,
              messageId: messageId ?? null,
            });
          }
        }

        let markSentRes: AlertClaimFinalizeResult = { status: "db_error" };
        for (let attempt = 0; attempt <= FINALIZE_BACKOFF_MS.length; attempt++) {
          try {
            markSentRes = await deps.repo.markInvoiceAlertSent({
              companyId: company.id,
              invoiceId: inv.id,
              sentCol,
              claimCol,
              tokenCol,
              claimToken,
            });
          } catch {
            markSentRes = { status: "db_error" };
          }
          if (markSentRes.status !== "db_error") {
            break;
          }
          if (attempt < FINALIZE_BACKOFF_MS.length) {
            await sleepMs(FINALIZE_BACKOFF_MS[attempt]);
          }
        }

        if (markSentRes.status === "updated") {
          let queueFinalizedOk = true;
          if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryDelivered) {
            try {
              const finQ = await deps.repo.finalizeDeliveryDelivered({
                id: reservedJobId,
                companyId: company.id,
                claimToken: reservedToken,
                messageId: messageId ?? null,
              });
              if (finQ !== "updated") {
                queueFinalizedOk = false;
                logger.warn("alerts.queue_finalize_delivered_lost_ownership", {
                  callerType,
                  alertId: inv.id,
                  tier,
                  messageId: messageId ?? null,
                });
              }
            } catch {
              queueFinalizedOk = false;
              logger.error("alerts.queue_finalize_delivered_failed", {
                callerType,
                alertId: inv.id,
                tier,
                messageId: messageId ?? null,
              });
            }
          }
          if (queueFinalizedOk) {
            sent.push({
              invoiceNumber: inv.invoice_number,
              tier,
              messageId,
            });
          } else {
            // A4: Do NOT report pure success when durable queue finalization failed
            failed.push({
              invoiceNumber: inv.invoice_number,
              tier,
              outcome: "db_finalize_failed",
              failureCategory: "db_finalize_failed",
              retryable: false,
              messageId,
              error: GENERIC_ERRORS.alertStateUpdateFailed,
            });
          }
        } else if (markSentRes.status === "lost_ownership") {
          logger.warn("alerts.brevo_sent_ownership_lost", {
            callerType,
            alertId: inv.id,
            tier,
            messageId: messageId ?? null,
            recipientEmail: maskEmail(finalRecipient),
            outcome: "uncertain_external_delivery",
          });
          if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
            await deps.repo
              .finalizeDeliveryFailure({
                id: reservedJobId,
                companyId: company.id,
                claimToken: reservedToken,
                nextStatus: "delivery_unknown",
                nextAttemptAtIso: null,
                failureCategory: "uncertain_ownership_lost",
                httpStatus: 201,
                errorCode: "POST_201_OWNERSHIP_LOST",
                providerMessageId: messageId ?? null,
              })
              .catch(() => {});
          }
          failed.push({
            invoiceNumber: inv.invoice_number,
            tier,
            outcome: "uncertain_ownership_lost",
            failureCategory: "uncertain_ownership_lost",
            retryable: false,
            messageId,
            error: GENERIC_ERRORS.alertOwnershipLostAfterSend,
          });
        } else {
          logger.error("alerts.mark_sent_failed", {
            callerType,
            alertId: inv.id,
            tier,
            messageId: messageId ?? null,
            errorCategory: "DatabaseUpdateError",
          });
          if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
            await deps.repo
              .finalizeDeliveryFailure({
                id: reservedJobId,
                companyId: company.id,
                claimToken: reservedToken,
                nextStatus: "delivery_unknown",
                nextAttemptAtIso: null,
                failureCategory: "db_finalize_failed",
                httpStatus: 201,
                errorCode: "POST_201_DB_FINALIZE_FAILED",
                providerMessageId: messageId ?? null,
              })
              .catch(() => {});
          }
          failed.push({
            invoiceNumber: inv.invoice_number,
            tier,
            outcome: "db_finalize_failed",
            failureCategory: "db_finalize_failed",
            retryable: false,
            messageId,
            error: GENERIC_ERRORS.alertStateUpdateFailed,
          });
        }
      } catch (err) {
        logger.error("alerts.mark_sent_failed", {
          callerType,
          alertId: inv.id,
          tier,
          messageId: messageId ?? null,
          errorCategory: err instanceof Error ? err.name : "DatabaseUpdateError",
        });
        if (reservedJobId && reservedToken && deps.repo.finalizeDeliveryFailure) {
          await deps.repo
            .finalizeDeliveryFailure({
              id: reservedJobId,
              companyId: company.id,
              claimToken: reservedToken,
              nextStatus: "delivery_unknown",
              nextAttemptAtIso: null,
              failureCategory: "db_finalize_failed",
              httpStatus: 201,
              errorCode: "POST_201_EXCEPTION",
              providerMessageId: messageId ?? null,
            })
            .catch(() => {});
        }
        failed.push({
          invoiceNumber: inv.invoice_number,
          tier,
          outcome: "db_finalize_failed",
          failureCategory: "db_finalize_failed",
          retryable: false,
          messageId,
          error: GENERIC_ERRORS.alertStateUpdateFailed,
        });
      }
    }
  }

  return {
    status: failed.length > 0 && sent.length === 0 ? 502 : 200,
    body: {
      asOfDate,
      recipient: maskEmail(finalRecipient),
      sentCount: sent.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      sent,
      skipped,
      failed,
    },
  };
}

/**
 * GET /api/send-alerts — CRON ONLY.
 * Authenticated exclusively by CRON_SECRET (SHA-256 + timingSafeEqual).
 * Never reads or writes either user rate-limit store.
 * Selects production companies only (is_sandbox = false).
 */
export async function handleCronSendAlerts(
  req: Request,
  deps: AlertsHandlerDeps
): Promise<HandlerResponse> {
  const logger = deps.logger ?? createDefaultLogger();
  const nowMs = deps.nowMs ?? (() => Date.now());

  const token = extractBearerToken(req);
  if (!token) {
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  const cronSecret = deps.env.cronSecret?.trim();
  if (!cronSecret) {
    logger.error("alerts.cron_secret_unset");
    return errorResponse(500, GENERIC_ERRORS.configError);
  }

  if (!timingSafeSecretEqual(token, cronSecret)) {
    logger.warn("alerts.cron_unauthorized");
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  const targetCompanies: AlertCompanyRow[] = [];
  try {
    if (deps.repo.listProductionCompaniesPage) {
      let afterCreatedAt: string | null = null;
      let afterId: string | null = null;
      const PAGE_SIZE = 50;
      const MAX_PAGES = 200; // hard safety bound = 10,000 companies
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await deps.repo.listProductionCompaniesPage({
          afterCreatedAt,
          afterId,
          pageSize: PAGE_SIZE,
        });
        if (rows.length === 0) break;
        targetCompanies.push(...rows);
        const last = rows[rows.length - 1];
        if (rows.length < PAGE_SIZE || !last.created_at) break;
        afterCreatedAt = last.created_at;
        afterId = last.id;
      }
    } else {
      targetCompanies.push(...(await deps.repo.listProductionCompanies()));
    }
  } catch {
    logger.error("alerts.cron_list_companies_failed");
    return errorResponse(500, GENERIC_ERRORS.unexpected);
  }

  const asOfDate = new Date(nowMs()).toISOString().slice(0, 10);

  return processAlertBatch({
    targetCompanies,
    asOfDate,
    deps,
    logger,
    callerType: "cron",
  });
}

/**
 * POST /api/send-alerts — USER ONLY.
 *
 * Evaluation order:
 * 1. Validate Bearer header format & reject CRON_SECRET before user auth (401).
 * 2. Verify Supabase user token server-side (401).
 * 3. Apply existing IP-based rate limit (429 + Retry-After).
 * 4. Validate workspace ownership (404 identical body for missing/foreign).
 * 5. Validate request payload; reject recipientEmail (400).
 * 6. Apply per-user rate limit (429 + Retry-After).
 * 7. Execute alert send strictly to ALERT_RECIPIENT_EMAIL.
 */
export async function handleUserSendAlerts(
  req: Request,
  deps: AlertsHandlerDeps
): Promise<HandlerResponse> {
  const logger = deps.logger ?? createDefaultLogger();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const rateLimiter = deps.rateLimiter ?? checkRateLimit;

  // 0. Enforce same-origin browser protection on user-triggered POST
  if (!isSameOriginRequest(req)) {
    return errorResponse(403, GENERIC_ERRORS.forbiddenOrigin);
  }

  // 1. Validate Bearer header format & reject CRON_SECRET before user auth
  const token = extractBearerToken(req);
  if (!token) {
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  const cronSecret = deps.env.cronSecret?.trim();
  if (cronSecret && timingSafeSecretEqual(token, cronSecret)) {
    logger.warn("alerts.cron_secret_rejected_on_post");
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }

  // 2. Verify Supabase user token, block anonymous sessions AND unverified emails (H-3 / AUD-H-02)
  const user = await verifySupabaseUserToken(deps.authVerifier, token);
  if (!user) {
    return errorResponse(401, GENERIC_ERRORS.unauthorized);
  }
  if (user.isAnonymous) {
    logger.warn("alerts.anonymous_user_blocked", { userId: user.id });
    return errorResponse(403, GENERIC_ERRORS.anonymousForbidden);
  }
  if (user.emailConfirmed !== true) {
    logger.warn("alerts.unverified_email_blocked", { userId: user.id });
    return errorResponse(403, GENERIC_ERRORS.emailUnverified);
  }

  // 3. Apply IP-based rate limit (prefers shared distributed limiter from migration 012)
  const clientIp = getClientIp(req);
  const ipLimit = deps.asyncRateLimiter
    ? await deps.asyncRateLimiter({
        key: `alerts:${clientIp}`,
        maxRequests: ALERTS_RATE_LIMIT_MAX,
        windowMs: ALERTS_RATE_LIMIT_WINDOW_MS,
        nowMs: nowMs(),
      })
    : rateLimiter({
        key: `alerts:${clientIp}`,
        maxRequests: ALERTS_RATE_LIMIT_MAX,
        windowMs: ALERTS_RATE_LIMIT_WINDOW_MS,
        nowMs: nowMs(),
      });
  if (!ipLimit.allowed) {
    if (ipLimit.unavailable) {
      logger.error("alerts.rate_limiter_unavailable", { userId: user.id });
      return errorResponse(503, GENERIC_ERRORS.rateLimiterUnavailable);
    }
    logger.warn("alerts.rate_limit_ip", { userId: user.id });
    return errorResponse(429, GENERIC_ERRORS.rateLimited, {
      retryAfterSeconds: ipLimit.retryAfterSeconds,
    });
  }

  // 4. Parse body with strict content-type & streaming byte limit
  const parsedBody = await parseJsonBodyWithLimit(req, MAX_ALERTS_BODY_BYTES, {
    requireContentType: true,
  });
  if (!parsedBody.ok) {
    return errorResponse(
      parsedBody.status,
      parsedBody.status === 413
        ? GENERIC_ERRORS.payloadTooLarge
        : GENERIC_ERRORS.invalidPayload
    );
  }

  const body = parsedBody.data;
  if (!isValidUuid(body.companyId)) {
    return errorResponse(400, GENERIC_ERRORS.invalidPayload);
  }
  const companyId = body.companyId.trim();

  let ownedCompany: AlertCompanyRow | null;
  try {
    ownedCompany = await deps.repo.findOwnedCompany(companyId, user.id);
  } catch {
    logger.error("alerts.company_lookup_failed", { userId: user.id });
    return errorResponse(500, GENERIC_ERRORS.unexpected);
  }

  if (!ownedCompany) {
    return errorResponse(404, GENERIC_ERRORS.workspaceNotFound);
  }

  // AUD-M-01: NEVER dispatch real outbound Brevo emails from sandbox/demo workspaces
  if (ownedCompany.is_sandbox) {
    logger.warn("alerts.sandbox_workspace_blocked", {
      userId: user.id,
      companyId: ownedCompany.id,
    });
    return errorResponse(403, GENERIC_ERRORS.sandboxAlertsForbidden);
  }

  // 5. Validate request payload (recipientEmail forbidden; control fields ignored)
  if (Object.prototype.hasOwnProperty.call(body, "recipientEmail")) {
    return errorResponse(400, GENERIC_ERRORS.invalidPayload);
  }

  const rawAsOfInput = body.asOfDate;
  const serverTodayIso = new Date(nowMs()).toISOString().slice(0, 10);
  let asOfDate = serverTodayIso;

  if (rawAsOfInput !== undefined && rawAsOfInput !== null) {
    if (typeof rawAsOfInput !== "string") {
      return errorResponse(400, GENERIC_ERRORS.invalidPayload);
    }
    const trimmed = rawAsOfInput.trim();
    if (trimmed) {
      if (!DATE_REGEX.test(trimmed)) {
        return errorResponse(400, GENERIC_ERRORS.invalidPayload);
      }
      const normalized = normalizeDateToIso(trimmed);
      if (!normalized) {
        return errorResponse(400, GENERIC_ERRORS.invalidPayload);
      }
      // Sandbox workspaces are already rejected above (AUD-M-01);
      // production alert evaluations always anchor to server today (R3-L-02).
      asOfDate = serverTodayIso;
    }
  }

  // 6. Apply per-user rate limit
  const userLimit = deps.asyncRateLimiter
    ? await deps.asyncRateLimiter({
        key: `alerts:user:${user.id}`,
        maxRequests: ALERTS_RATE_LIMIT_MAX,
        windowMs: ALERTS_RATE_LIMIT_WINDOW_MS,
        nowMs: nowMs(),
      })
    : rateLimiter({
        key: `alerts:user:${user.id}`,
        maxRequests: ALERTS_RATE_LIMIT_MAX,
        windowMs: ALERTS_RATE_LIMIT_WINDOW_MS,
        nowMs: nowMs(),
      });
  if (!userLimit.allowed) {
    if (userLimit.unavailable) {
      logger.error("alerts.rate_limiter_unavailable", { userId: user.id });
      return errorResponse(503, GENERIC_ERRORS.rateLimiterUnavailable);
    }
    logger.warn("alerts.rate_limit_user", { userId: user.id });
    return errorResponse(429, GENERIC_ERRORS.rateLimited, {
      retryAfterSeconds: userLimit.retryAfterSeconds,
    });
  }

  // 7. Execute alert send strictly to ALERT_RECIPIENT_EMAIL for this one company
  return processAlertBatch({
    targetCompanies: [ownedCompany],
    asOfDate,
    deps,
    logger,
    callerType: "user",
  });
}
