export type AllowedErrorStatus =
  400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503;

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface SecurityLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

const SENSITIVE_KEY_PATTERN =
  /(authorization|api[-_]?key|secret|token|jwt|password|service[-_]?role|cookie|raw[-_]?body|response[-_]?body)/i;
const EMAIL_PATTERN =
  /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function maskEmail(email: string | null | undefined): string {
  if (!email) return "[redacted]";
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return "[redacted]";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  return `${local[0]}***@${domain}`;
}

function sanitizeLogValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return "[REDACTED]";
  }
  if (key.toLowerCase().includes("email") && typeof value === "string") {
    return maskEmail(value);
  }
  if (typeof value === "string") {
    return value
      .replace(BEARER_PATTERN, "Bearer [REDACTED]")
      .replace(EMAIL_PATTERN, "$1***@$2");
  }
  if (value instanceof Error) {
    return value.name || "Error";
  }
  return value;
}

export function sanitizeLogFields(
  fields?: Record<string, unknown>
): Record<string, unknown> {
  if (!fields) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    clean[key] = sanitizeLogValue(key, value);
  }
  return clean;
}

export function createDefaultLogger(): SecurityLogger {
  return {
    info(event, fields) {
      console.info(
        JSON.stringify({ level: "info", event, ...sanitizeLogFields(fields) })
      );
    },
    warn(event, fields) {
      console.warn(
        JSON.stringify({ level: "warn", event, ...sanitizeLogFields(fields) })
      );
    },
    error(event, fields) {
      console.error(
        JSON.stringify({ level: "error", event, ...sanitizeLogFields(fields) })
      );
    },
  };
}

export function errorResponse(
  status: AllowedErrorStatus,
  error: string,
  extra?: { code?: string; retryAfterSeconds?: number }
): HandlerResponse {
  const body: Record<string, unknown> = { error };
  if (extra?.code) {
    body.code = extra.code;
  }
  const headers: Record<string, string> = {};
  if (
    (status === 429 || status === 503) &&
    typeof extra?.retryAfterSeconds === "number"
  ) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(extra.retryAfterSeconds)));
  } else if (status === 503) {
    headers["Retry-After"] = "30";
  }
  return Object.keys(headers).length > 0 ? { status, body, headers } : { status, body };
}

export const GENERIC_ERRORS = {
  unauthorized: "Unauthorized.",
  forbiddenOrigin: "Forbidden origin.",
  workspaceNotFound: "Workspace not found.",
  sandboxNotFound: "No editable sandbox found for this account.",
  invalidPayload: "Invalid request payload.",
  payloadTooLarge: "Request payload exceeds the maximum allowed size.",
  rateLimited: "Too many requests. Please wait a moment and retry.",
  rateLimiterUnavailable:
    "Rate limiting service temporarily unavailable. Request blocked safely.",
  anonymousForbidden:
    "Anonymous sandbox sessions cannot trigger external emails or metered AI requests. Sign in with a verified account.",
  emailUnverified:
    "Please verify your email address before accessing protected API endpoints.",
  sandboxAlertsForbidden:
    "Outbound email alerts are disabled for sandbox and demo workspaces.",
  queueReservationFailed:
    "Failed to persist durable notification reservation. Email was not sent.",
  configError: "Server configuration error.",
  unexpected: "An unexpected server error occurred.",
  emailDeliveryFailed: "Email delivery failed.",
  alertStateUpdateFailed: "Alert status update failed.",
  alertOwnershipLostAfterSend:
    "Alert email was accepted by provider, but claim ownership was lost before finalization.",
} as const;
