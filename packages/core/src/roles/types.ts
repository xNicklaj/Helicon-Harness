import type { CliName, Family, Tier } from "../schemas/index.js";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export type RoleName =
  | "router"
  | "scanner"
  | "planner"
  | "plan_reviewer"
  | "worker"
  | "reviewer"
  | "final_reviewer"
  | "summarizer"
  | "journaler"
  | (string & {});

export type EnvironmentKind = "throwaway" | "worktree" | "main";

/** One model seat as a given CLI addresses it. */
export interface ModelEntry {
  /** Exact string the CLI's `--model` expects (alias or full name). */
  id: string;
  cli: CliName;
  family: Family;
  tier?: Tier;
  label: string;
  /** Tokens the model's context holds, for screens that show how full it is. */
  context_window?: number;
  /** Some CLIs encode effort in the model id (e.g. agy `-xhigh` suffixes). */
  effort_style?: "flag" | "suffix" | "none";
}

export interface RoleConfig {
  /** Tier reference (preferred) or explicit model id. */
  tier?: Tier;
  model?: string;
  /** `claude` | `gemini` | `other` (= other family than the authors). */
  family?: Family | "other";
  cli?: CliName;
  effort?: Effort;
  system_prompt?: string;
  max_turns?: number;
  tools?: string[];
  disallowed_tools?: string[];
  bash?: boolean;
  commands?: string[];
  mcp_servers?: string[];
  mcp_tools?: string[];
  environment?: EnvironmentKind;
  /** Model refs `model@cli`, tried in order when a quota is paused. */
  fallbacks?: string[];
  /** Tier for large/risky inputs (plan review, final review). */
  large_tier?: Tier;
  allow_subagents?: boolean;
  permission_mode?: string;
}

export interface EscalationConfig {
  ladder: Tier[];
  retries_per_rung: number;
  effort_bump: boolean;
  switch_family_at_top: boolean | "optional";
  on_exhausted: "orchestrator" | "user";
  continue_from_attempt: boolean;
}

export interface AccountConfig {
  max_concurrency: number;
  /** Backoff after a quota pause, in seconds (doubles up to max). */
  backoff_initial_s: number;
  backoff_max_s: number;
}

export interface HarnessConfig {
  models: ModelEntry[];
  roles: Record<string, RoleConfig>;
  escalation: EscalationConfig;
  accounts: Record<CliName, AccountConfig>;
  timeouts: { wall_minutes: number; inactivity_minutes: number; kill_grace_s: number };
  personas: "off" | "display_only" | "free_text";
  plan_review: { max_rounds: number };
  final_review: { max_followup_rounds: number };
  parallel_code_tasks: number;
  dirty_tree: "refuse" | "snapshot";
  summarize_failures: boolean;
  keep_refs_days: number;
  /** Hermes warns when a task uses more than this multiple of the usual tokens for its kind. */
  soft_budget_factor?: number;
  retention?: { compress_after_days: number; cap_mb?: number };
}
