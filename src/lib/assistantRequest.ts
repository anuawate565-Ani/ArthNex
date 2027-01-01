export interface AssistantHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AssistantRequestPayload {
  question: string;
  asOfDate: string;
  companyId?: string;
  history?: AssistantHistoryTurn[];
}

export const CLIENT_MAX_HISTORY_TURNS = 6;
export const CLIENT_MAX_HISTORY_TURN_CHARS = 800;

/**
 * Builds the POST /api/assistant request body, omitting `companyId` when
 * null, undefined, or blank so `"companyId": null` is never serialized.
 * Also attaches a bounded, sanitized conversation history scoped by the caller
 * to the active workspace.
 */
export function buildAssistantRequestPayload(params: {
  companyId: string | null | undefined;
  question: string;
  asOfDate: string;
  history?: AssistantHistoryTurn[];
}): AssistantRequestPayload {
  const payload: AssistantRequestPayload = {
    question: params.question,
    asOfDate: params.asOfDate,
  };
  if (typeof params.companyId === "string" && params.companyId.trim().length > 0) {
    payload.companyId = params.companyId.trim();
  }
  if (Array.isArray(params.history) && params.history.length > 0) {
    const clean = params.history
      .filter(
        (h): h is AssistantHistoryTurn =>
          (h?.role === "user" || h?.role === "assistant") &&
          typeof h?.content === "string" &&
          h.content.trim().length > 0
      )
      .slice(-CLIENT_MAX_HISTORY_TURNS)
      .map((h) => ({
        role: h.role,
        content: h.content.trim().slice(0, CLIENT_MAX_HISTORY_TURN_CHARS),
      }));
    if (clean.length > 0) {
      payload.history = clean;
    }
  }
  return payload;
}
