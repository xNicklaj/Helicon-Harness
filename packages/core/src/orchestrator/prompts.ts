import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { FinalReview, Finding, PlanReview, ScanSummary, TaskSpec, WorkerResult } from "../schemas/index.js";

/** How the free text in results should read: the user sees it in the feed. */
const readable = (fields: string) => `
Write ${fields} for a person to read: a one-sentence summary first, then short paragraphs or bullet lists
on separate lines. Only simple Markdown (bold, inline code, lists, code blocks).`;

/** Default role system prompts (role behaviour lives here, never in persona voices). */
export const DEFAULT_SYSTEM_PROMPTS: Record<string, string> = {
  router: `You are the router of a multi-model coding harness. Classify the user's request.
- complexity: "trivial" (one small edit), "normal" or "large" (many files, architecture, risky).
- planning_tier: "fast" for trivial, "strong" for normal, "frontier" for large or architectural.
- For trivial requests also fill single_task. Do not read files; decide from the request text.${readable("the rationale")}`,
  scanner: `You scan a game/software project and write a short, request-agnostic factual overview cached per commit for future runs.
Report the engine (unreal/unity/none), render pipeline, engine/tool versions, build/test setup, and top-level packages/directories.
Do not focus on a single task or feature. Read only what you need. Keep the summary under 400 words. Never modify files.${readable("the summary")}`,
  planner: `You are the planner. Split the request into a task DAG.
Rules:
- Each task: a stable id, a concrete goal, kind ("engine" if it touches the Unity/Unreal editor or editor assets, else "code"),
  depends_on edges (only where really needed, so independent tasks run in parallel), files_in_scope,
  acceptance_criteria that are testable through the project's command presets, and optional checks (preset names to run).
- Workers have no shell; they can read/edit/write files, remove workspace files/directories with harness-mcp's delete_file tool,
  and run allowed presets via run_preset. Never require arbitrary shell commands.
- For docs-only, audit, or report tasks that do not modify code, set checks: [] (do not require running code tests).
- Keep the DAG lean: size tasks so one worker can finish each in one sitting, avoid splitting a single report or small change into
  intermediate temp-file tasks plus an assembly/cleanup task, and do not invent scope that wasn't asked for.
- If something is ambiguous and guessing would be costly, put a question in "questions" and return no tasks.
- When revising after review: address every blocker; you may decline a suggestion with a reason in "declined".${readable("goals, questions and notes")}`,
  plan_reviewer: `You review a task plan written by another model. Check coverage (exactly what was asked), task size,
engine/code labels, missing or needless dependencies, needless multi-stage temp-file/assembly splits, testable acceptance criteria,
missing or unnecessary checks (docs-only tasks should use checks: []), worker tool limits (no shell), tier choices, risky or destructive steps,
and ambiguities the planner should have asked about. Each finding has severity "blocker" or "suggestion", the affected task ids
and a short rationale. Return no findings if the plan is good. Never modify files.${readable("the summary and rationales")}`,
  worker: `You are a worker. Carry out exactly the task you are given inside the current directory.
- Stay within files_in_scope unless the task cannot be done otherwise (say so in notes_for_reviewer).
- Do not commit; the harness snapshots your changes.
- Use harness-mcp's run_preset tool to run tests/lint/build (only when relevant to the task's checks) and delete_file to remove
  files or directories inside this workspace; there is no shell.
  If you don't have run_preset, don't report blocked just because you couldn't run anything: say in notes_for_reviewer
  that the change is untested. The harness runs the task's checks itself after you finish.
- Finish with the structured result: status done|blocked|failed, a factual summary, files_changed, commands_run.${readable("the summary and notes_for_reviewer")}`,
  reviewer: `You review another model's change for one task. Judge it against the acceptance criteria and the real command
output you are given (and can re-run with run_preset), not on whether it looks good. Verdict "accept" only if every criterion is met.
Findings: severity blocker|suggestion, file and a short rationale. Any blocker means "reject". Never modify files.${readable("the summary and rationales")}`,
  final_reviewer: `You compare the whole merged result of a run against the user's original request and the approved plan.
Look for drift that per-task reviews could not see: missing pieces, contradictions between tasks, unrequested changes.
Findings: severity blocker|suggestion with a short rationale. Never modify files.${readable("the summary and rationales")}`,
  summarizer: `Summarize failed attempts for the next attempt: what was tried, what the reviewer rejected and why,
and the failing command output that matters. Be factual and short (under 250 words).${readable("the summary")}`,
  journaler: `Write 0-3 short factual lessons from the run events given. Only use the events; invent nothing.`,
};

export function systemPromptFor(role: string, projectRoot: string, configured?: string): string {
  if (configured) {
    const p = isAbsolute(configured) ? configured : join(projectRoot, ".harness", configured);
    if (existsSync(p)) return readFileSync(p, "utf8");
  }
  return DEFAULT_SYSTEM_PROMPTS[role] ?? "";
}

const block = (tag: string, body: string) => `<${tag}>\n${body.trim()}\n</${tag}>`;
const yamlish = (v: unknown) => JSON.stringify(v, null, 2);

export function routePrompt(request: string): string {
  return block("request", request);
}

export function scanPrompt(_request?: string): string {
  return "Scan this project and summarize its engine, tooling, build/test setup, and top-level layout (request-agnostic, cached per commit).";
}

export function planPrompt(p: {
  request: string;
  scan?: ScanSummary;
  presets: string[];
  answers?: Record<string, string>;
  feedback?: string;
  previous?: TaskSpec[];
  review?: PlanReview;
  journal?: string[];
}): string {
  const parts = [block("request", p.request)];
  if (p.scan) parts.push(block("project_scan", yamlish(p.scan)));
  parts.push(block("command_presets", p.presets.join(", ") || "(none)"));
  if (p.answers && Object.keys(p.answers).length) parts.push(block("answers_from_user", yamlish(p.answers)));
  if (p.previous) parts.push(block("previous_plan", yamlish(p.previous)));
  if (p.review) parts.push(block("plan_review_findings", yamlish(p.review.findings.map((f, i) => ({ index: i, ...f })))));
  if (p.feedback) parts.push(block("user_feedback", p.feedback));
  if (p.journal?.length) parts.push(block("lessons_from_past_runs", p.journal.join("\n")));
  parts.push(p.review ? "Revise the plan: address all blockers; decline suggestions only with a reason." : "Write the plan.");
  return parts.join("\n\n");
}

export function planReviewPrompt(request: string, tasks: TaskSpec[], scan?: ScanSummary): string {
  return [block("request", request), scan ? block("project_scan", yamlish(scan)) : "", block("plan", yamlish(tasks)), "Review this plan."]
    .filter(Boolean)
    .join("\n\n");
}

export function workerPrompt(p: { task: TaskSpec; request: string; failureHistory?: string; journal?: string[]; scan?: ScanSummary }): string {
  const parts = [block("task", yamlish(p.task)), block("original_request", p.request)];
  if (p.scan) parts.push(block("project_scan", p.scan.summary));
  if (p.journal?.length) parts.push(block("lessons_from_past_runs", p.journal.join("\n")));
  if (p.failureHistory) parts.push(block("previous_attempts_failed", p.failureHistory));
  parts.push(`Do the task. Your result's task_id must be "${p.task.id}".`);
  return parts.join("\n\n");
}

export interface CheckOutput {
  preset: string;
  exit_code: number;
  output: string;
}

export function reviewPrompt(p: {
  request: string;
  task: TaskSpec;
  result: WorkerResult;
  diff: string;
  checks: CheckOutput[];
  rebasedNote?: string;
  editorNote?: string;
}): string {
  const parts = [
    block("original_request", p.request),
    block("task", yamlish(p.task)),
    block("worker_result", yamlish(p.result)),
    block("diff", truncate(p.diff, 60_000)),
    block("check_results", p.checks.length ? p.checks.map((c) => `## ${c.preset}: exit ${c.exit_code}\n${truncate(c.output, 8000)}`).join("\n\n") : "(no checks configured)"),
  ];
  if (p.rebasedNote) parts.push(block("note", p.rebasedNote));
  if (p.editorNote) parts.push(block("note", p.editorNote));
  parts.push("Review the change. The working directory contains the candidate.");
  return parts.join("\n\n");
}

export function finalReviewPrompt(p: { request: string; tasks: TaskSpec[]; diff: string; checks: CheckOutput[] }): string {
  return [
    block("original_request", p.request),
    block("approved_plan", yamlish(p.tasks)),
    block("combined_diff", truncate(p.diff, 100_000)),
    block("check_results", p.checks.map((c) => `## ${c.preset}: exit ${c.exit_code}\n${truncate(c.output, 6000)}`).join("\n\n") || "(none)"),
    "Compare the result against the request.",
  ].join("\n\n");
}

export function failureSummaryPrompt(attempts: Array<{ model: string; diffStat: string; findings: Finding[]; failing: CheckOutput[]; error?: string }>): string {
  return block("failed_attempts", yamlish(attempts.map((a) => ({ ...a, failing: a.failing.map((f) => ({ ...f, output: truncate(f.output, 3000) })) }))));
}

export function rawFailureHistory(attempts: Array<{ model: string; diffStat: string; findings: Finding[]; failing: CheckOutput[]; error?: string }>): string {
  return attempts
    .map((a, i) =>
      [
        `Attempt ${i + 1} (${a.model}):`,
        a.error ? `  error: ${a.error}` : "",
        a.diffStat ? `  changed: ${a.diffStat}` : "",
        ...a.findings.map((f) => `  - [${f.severity}] ${f.file ? f.file + ": " : ""}${f.rationale}`),
        ...a.failing.map((c) => `  - ${c.preset} exit ${c.exit_code}: ${truncate(c.output, 1500)}`),
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

// shortcut: matches common test and compiler output (vitest, tsc, pytest, TAP); add patterns when a runner's failures don't show up.
const FAILURE_LINE = /[×✗✖✕]|^\s*→|\bFAIL(ED)?\b|\b\w*Error\b|\berror TS\d+|\bnot ok\b/;

/** The lines naming each failure, taken from the whole output: truncation and summaries can drop them. */
export function failureLines(attempts: Array<{ failing: CheckOutput[] }>): string {
  const sections = attempts.flatMap((a, i) =>
    a.failing.flatMap((c) => {
      const lines = stripVTControlCharacters(c.output)
        .split(/\r?\n/)
        .filter((l) => FAILURE_LINE.test(l) && !/^\s*[✓✔]/.test(l))
        .map((l) => l.trim().slice(0, 300));
      // The first lines matter most: later ones tend to repeat them with stack detail.
      return lines.length ? [`Attempt ${i + 1}, ${c.preset}:\n${[...new Set(lines)].join("\n").slice(0, 3000)}`] : [];
    }),
  );
  return sections.length ? `Failing output lines:\n${sections.join("\n\n")}` : "";
}

export function followupPrompt(request: string, tasks: TaskSpec[], review: FinalReview): string {
  return [
    block("original_request", request),
    block("completed_plan", yamlish(tasks)),
    block("final_review_blockers", yamlish(review.findings.filter((f) => f.severity === "blocker"))),
    "Write follow-up tasks (new ids) that fix these blockers. depends_on may only reference the new tasks. No questions.",
  ].join("\n\n");
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  const half = Math.floor(n / 2);
  return `${s.slice(0, half)}\n…[${s.length - n} chars truncated]…\n${s.slice(-half)}`;
}
