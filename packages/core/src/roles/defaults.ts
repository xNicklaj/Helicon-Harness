import type { HarnessConfig } from "./types.js";

/**
 * Built-in defaults (lowest override layer). Model ids are the exact strings
 * each CLI expects: Claude Code takes floating aliases; Antigravity ids come
 * from `agy models` without the effort suffix (confirmed in docs/spike-0.md).
 */
export const BUILTIN_DEFAULTS: HarnessConfig = {
  models: [
    { id: "opus", cli: "claude", family: "claude", tier: "frontier", label: "Opus 5.5", context_window: 1_000_000, effort_style: "flag" },
    { id: "sonnet", cli: "claude", family: "claude", tier: "strong", label: "Sonnet", context_window: 1_000_000, effort_style: "flag" },
    { id: "haiku", cli: "claude", family: "claude", tier: "fast", label: "Haiku", context_window: 1_000_000, effort_style: "flag" },
    { id: "gemini-4-argon", cli: "agy", family: "gemini", tier: "frontier", label: "Gemini 4 Argon", context_window: 1_048_576, effort_style: "flag" },
    { id: "gemini-4-carbon", cli: "agy", family: "gemini", tier: "strong", label: "Gemini 4 Carbon", context_window: 1_048_576, effort_style: "flag" },
    { id: "gemini-4-hydrogen", cli: "agy", family: "gemini", tier: "fast", label: "Gemini 4 Hydrogen", context_window: 1_048_576, effort_style: "flag" },
    // Opus is also offered through agy on Google AI Pro (same seat: still Calliope, still family claude).
    { id: "claude-opus-5-5", cli: "agy", family: "claude", tier: "frontier", label: "Opus 5.5 (agy)", context_window: 1_000_000, effort_style: "flag" },
  ],
  roles: {
    router: { tier: "fast", family: "claude", effort: "low", tools: [], environment: "throwaway", max_turns: 2 },
    scanner: {
      tier: "fast", family: "gemini", effort: "medium", tools: ["Read", "Grep", "Glob"],
      environment: "throwaway", max_turns: 20,
    },
    planner: {
      tier: "frontier", family: "claude", effort: "high", tools: ["Read", "Grep", "Glob"],
      environment: "throwaway", max_turns: 30,
    },
    plan_reviewer: {
      tier: "strong", large_tier: "frontier", family: "other", effort: "high", tools: ["Read", "Grep", "Glob"],
      environment: "throwaway", max_turns: 20,
    },
    worker: {
      tier: "strong", family: "claude", effort: "medium",
      tools: ["Read", "Edit", "Write", "Grep", "Glob", "MultiEdit"], bash: false,
      commands: ["tests", "lint", "build"], environment: "worktree", max_turns: 80, allow_subagents: false,
      permission_mode: "acceptEdits",
    },
    reviewer: {
      tier: "strong", large_tier: "frontier", family: "other", effort: "medium", tools: ["Read", "Grep", "Glob"],
      commands: ["tests", "lint"], environment: "throwaway", max_turns: 30,
    },
    final_reviewer: {
      tier: "strong", large_tier: "frontier", family: "other", effort: "high", tools: ["Read", "Grep", "Glob"],
      commands: ["tests", "lint"], environment: "throwaway", max_turns: 40,
    },
    summarizer: { tier: "fast", family: "claude", effort: "low", tools: [], environment: "throwaway", max_turns: 2 },
    journaler: { tier: "fast", family: "claude", effort: "low", tools: [], environment: "throwaway", max_turns: 2 },
  },
  escalation: {
    ladder: ["fast", "strong", "frontier"],
    retries_per_rung: 1,
    effort_bump: true,
    switch_family_at_top: "optional",
    on_exhausted: "orchestrator",
    continue_from_attempt: false,
  },
  accounts: {
    claude: { max_concurrency: 2, backoff_initial_s: 60, backoff_max_s: 3600 },
    agy: { max_concurrency: 2, backoff_initial_s: 60, backoff_max_s: 3600 },
  },
  timeouts: { wall_minutes: 60, inactivity_minutes: 10, kill_grace_s: 10 },
  personas: "display_only",
  plan_review: { max_rounds: 2 },
  final_review: { max_followup_rounds: 2 },
  parallel_code_tasks: 3,
  dirty_tree: "refuse",
  summarize_failures: true,
  keep_refs_days: 14,
  soft_budget_factor: 2,
  retention: { compress_after_days: 30 },
};
