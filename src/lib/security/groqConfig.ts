export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";

const VALID_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,127}$/;

export interface GroqModelConfig {
  model: string;
  usedDefault: boolean;
  invalidOverride: boolean;
}

/**
 * Resolves the server-side Groq model from an explicit override or
 * `process.env.GROQ_MODEL`, falling back safely to `openai/gpt-oss-20b`.
 * Server-only: never import this module into client components.
 */
export function resolveGroqModelConfig(explicitOverride?: string): GroqModelConfig {
  const raw = explicitOverride !== undefined ? explicitOverride : process.env.GROQ_MODEL;
  if (raw === undefined || raw === null) {
    return { model: DEFAULT_GROQ_MODEL, usedDefault: true, invalidOverride: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { model: DEFAULT_GROQ_MODEL, usedDefault: true, invalidOverride: false };
  }
  if (!VALID_MODEL_ID_REGEX.test(trimmed)) {
    return { model: DEFAULT_GROQ_MODEL, usedDefault: true, invalidOverride: true };
  }
  return { model: trimmed, usedDefault: false, invalidOverride: false };
}

export function resolveGroqModel(explicitOverride?: string): string {
  return resolveGroqModelConfig(explicitOverride).model;
}
