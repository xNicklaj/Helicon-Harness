/**
 * Subscription safety (§6): an API key in the environment overrides the
 * subscription login and would silently bill the API account.
 */
export const API_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "VERTEX_API_KEY",
  "OPENAI_API_KEY",
];

const API_KEY_PATTERN = /(^|_)(API_KEY|AUTH_TOKEN)$/;

export function isApiKeyVar(name: string): boolean {
  return API_KEY_VARS.includes(name) || (API_KEY_PATTERN.test(name) && /ANTHROPIC|CLAUDE|GEMINI|GOOGLE|VERTEX|OPENAI/.test(name));
}

/** Returns a copy of env with every API-key style variable removed, plus the names removed. */
export function stripApiKeys(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; removed: string[] } {
  const out: NodeJS.ProcessEnv = {};
  const removed: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (isApiKeyVar(k)) removed.push(k);
    else out[k] = v;
  }
  return { env: out, removed };
}

export class SubscriptionSafetyError extends Error {}

/** Refuse to start when a role config would require an API key (§6.1). */
export function assertNoApiKeyRequirement(extraEnv: Record<string, string> | undefined, where: string): void {
  for (const k of Object.keys(extraEnv ?? {})) {
    if (isApiKeyVar(k)) throw new SubscriptionSafetyError(`${where} sets ${k}; the harness only runs on subscription logins`);
  }
}
