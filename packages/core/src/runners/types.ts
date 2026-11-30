import type { Effort, ModelEntry } from "../roles/types.js";

export interface McpServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  type?: "stdio";
}

export interface RunIds {
  run?: string;
  task?: string;
  attempt?: number;
}

export interface RunRequest {
  role: string;
  model: ModelEntry;
  effort: Effort;
  cwd: string;
  systemPrompt: string;
  prompt: string;
  /** JSON Schema for the structured final result. */
  schema: object;
  /** Built-in tools to make available. */
  tools: string[];
  /** Extra allowlisted tool names (e.g. MCP tool patterns). */
  allowedTools: string[];
  disallowedTools: string[];
  mcpServers: Record<string, McpServerSpec>;
  /** Load the user's own MCP servers too; which of them may be called is set in `settings`. */
  userMcp?: boolean;
  permissionMode?: string;
  maxTurns?: number;
  resumeSessionId?: string;
  /** Extra directories outside cwd the model may read (e.g. staged attachments). */
  addDirs?: string[];
  /** Settings JSON for the CLI's `--settings` (this session only). */
  settings?: Record<string, unknown>;
  /** Extra env vars for the child (never API keys). */
  env?: Record<string, string>;
  ids: RunIds;
  /** Dimensions copied onto usage events. */
  dims: Record<string, string | number | undefined>;
  wallMs: number;
  inactivityMs: number;
  graceMs: number;
  signal?: AbortSignal;
}

export type RunStatus = "ok" | "no_result" | "quota" | "timeout" | "crashed" | "cancelled" | "error" | "unsafe";

export interface UsageTotals {
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
}

export interface RunOutcome {
  status: RunStatus;
  structured?: unknown;
  sessionId?: string;
  exitCode: number | null;
  /** Free-text final result, if any. */
  text?: string;
  error?: string;
  /** Totals as reported by the CLI's own result event (authoritative). */
  usage?: UsageTotals & { turns?: number; duration_ms?: number; cost_equiv?: number };
  /** Sum of per-turn usage as parsed from the stream. */
  turnUsage: UsageTotals;
  transcriptBlob?: string;
  durationMs: number;
  /** Model string the CLI reported it actually served (init event). */
  servedModel?: string;
  /** Seconds until a quota resets, when the CLI says so. */
  retryAfterS?: number;
  args: string[];
}

export interface CliRunner {
  readonly cli: "claude" | "agy";
  run(req: RunRequest): Promise<RunOutcome>;
}
