import { buildLadder, type LadderStep } from "../roles/resolve.js";
import { hermes, personaFor } from "../personas/personas.js";
import { runPreset } from "../presets/presets.js";
import type { Family, Finding, TaskSpec, WorkerResult } from "../schemas/index.js";
import type { WorkEnv } from "../vcs/adapter.js";
import { GitAdapter } from "../vcs/git.js";
import { CancelledError, ids, type MergedTask, type RunContext } from "./context.js";
import { failureLines, failureSummaryPrompt, rawFailureHistory,reviewPrompt, workerPrompt, type CheckOutput } from "./prompts.js";
import { newId } from "../util/ids.js";

export type TaskOutcome =
  | { status: "merged"; merged: MergedTask }
  | { status: "exhausted"; failures: FailureRecord[] }
  | { status: "skipped"; reason: string };

export interface FailureRecord {
  attempt: number;
  model: string;
  tier: string;
  diffStat: string;
  findings: Finding[];
  failing: CheckOutput[];
  error?: string;
  kind: "rejected" | "checks_failed" | "worker_failed" | "invalid_result" | "infra";
}

type Seat = { model: string; cli: string; family: Family };

/** Runs a set of presets in an environment and returns their outputs. */
export async function runChecks(ctx: RunContext, names: string[], cwd: string, taskId?: string, attempt?: number): Promise<CheckOutput[]> {
  if (!names.length) return [];
  const release = ctx.checkLock ? await ctx.checkLock.acquire(taskId ?? "final-review") : undefined;
  try {
    const out: CheckOutput[] = [];
    for (const n of names) {
      const p = ctx.project.presets[n];
      if (!p) {
        out.push({ preset: n, exit_code: 127, output: `preset ${n} is not defined in .harness/commands.yaml` });
        continue;
      }
      const builtins = { project: ctx.project.yaml.project_file ? `${cwd}/${ctx.project.yaml.project_file}` : cwd };
      const started_at = new Date().toISOString();
      const r = await runPreset(n, p, {}, { cwd, builtins, signal: ctx.signal });
      const blob = undefined;
      ctx.bus.emit({ type: "preset.ran", ...ids(ctx, taskId, attempt), blobs: blob, data: { preset: n, started_at, argv: r.argv, exit_code: r.exit_code, duration_ms: r.duration_ms, output: r.output.slice(-20000), source: "harness" } });
      out.push({ preset: n, exit_code: r.exit_code, output: r.output });
    }
    return out;
  } finally {
    release?.();
  }
}

function subject(goal: string): string {
  const s = goal.split("\n")[0]!.trim();
  return s.length > 72 ? s.slice(0, 69) + "..." : s;
}

export function commitMessage(ctx: RunContext, task: TaskSpec, summary: string, authors: Seat[], reviewers: Seat[]): string {
  const trailers = ctx.project.vcs.commitMetadata({
    "Harness-Run": ctx.run.runId,
    "Harness-Task": task.id,
    "Harness-Models": [...authors.map((a) => `${a.model}@${a.cli} (author)`), ...reviewers.map((r) => `${r.model}@${r.cli} (review)`)].join(", "),
  });
  return `${subject(task.goal)}\n\n${summary.trim()}\n\n${trailers}\n`;
}

/**
 * Per-task loop (§2): prepare environment → worker → snapshot candidate →
 * cross-family review → merge, or escalate up the ladder.
 */
export async function runTask(ctx: RunContext, task: TaskSpec): Promise<TaskOutcome> {
  const cfg = ctx.project.layered.config;
  const workerRole = cfg.roles.worker!;
  // Checks are optional in a plan: omitted defaults to `tests`, while explicit `[]` opts out (e.g. docs-only tasks).
  if (task.checks === undefined && ctx.project.presets.tests) task.checks = ["tests"];
  const ladder = buildLadder(cfg, {
    tier: task.tier ?? workerRole.tier ?? "strong",
    family: task.worker ?? (workerRole.family as Family | undefined) ?? "claude",
    effort: workerRole.effort ?? "medium",
  });
  const failures: FailureRecord[] = [];
  let authors: Seat[] = [];
  let attempt = 0;
  ctx.bus.emit({ type: "task.started", ...ids(ctx, task.id), data: { goal: task.goal, kind: task.kind, ladder } });

  ladderLoop: for (let i = 0; i < ladder.length; i++) {
    const step = ladder[i]!;
    if (i > 0) {
      const prev = ladder[i - 1]!;
      const why = failures.at(-1)?.kind ?? "failed";
      ctx.bus.emit({ type: "escalation", ...ids(ctx, task.id), data: { from: prev, to: step, reason: why } });
      ctx.bus.emit({ type: "studio.message", ...ids(ctx, task.id), data: { persona: "Hermes", text: hermes.escalated(task.id, `${prev.family}/${prev.tier}`, `${step.family}/${step.tier} (${step.effort})`, why), raw: "escalation" } });
    }
    let infraRetries = 0;
    for (;;) {
      if (ctx.signal.aborted) throw new CancelledError();
      attempt++;
      const r = await runAttempt(ctx, task, step, attempt, failures, cfg.escalation.continue_from_attempt ? authors : []);
      if (r.kind === "merged") return { status: "merged", merged: r.merged };
      if (r.kind === "blocked") {
        // Blocked signals a missing capability or impossible criterion; skip remaining ladder rungs and respec/ask user.
        failures.push(r.failure);
        break ladderLoop;
      }
      if (r.kind === "infra") {
        ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "infra_retry", error: r.error } });
        if (infraRetries++ < 1) continue; // retry once on the same tier
        const choice = await askUser(ctx, task.id, "infra_failure", `Task ${task.id} failed twice for infrastructure reasons: ${r.error}`, ["retry", "escalate", "skip", "abort"]);
        if (choice === "retry") {
          infraRetries = 0;
          continue;
        }
        if (choice === "skip") return { status: "skipped", reason: "user skipped after infrastructure failures" };
        if (choice === "abort") throw new CancelledError("aborted by user");
        failures.push({ attempt, model: r.model ?? "?", tier: step.tier, diffStat: "", findings: [], failing: [], error: r.error, kind: "infra" });
        break;
      }
      if (r.kind === "conflict") {
        // Never auto-resolved: new attempt from the new tip, counted as an infrastructure retry.
        ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "infra_retry", reason: "merge conflict", files: r.files } });
        if (infraRetries++ < 2) continue;
        failures.push({ attempt, model: r.model ?? "?", tier: step.tier, diffStat: "", findings: [], failing: [], error: `merge conflicts: ${r.files.join(", ")}`, kind: "infra" });
        break;
      }
      failures.push(r.failure);
      if (cfg.escalation.continue_from_attempt && r.author) authors = [...authors, r.author];
      break;
    }
  }
  ctx.bus.emit({ type: "task.finished", ...ids(ctx, task.id), data: { status: "exhausted", attempts: attempt } });
  return { status: "exhausted", failures };
}

type AttemptResult =
  | { kind: "merged"; merged: MergedTask }
  | { kind: "failed"; failure: FailureRecord; author?: Seat }
  | { kind: "blocked"; failure: FailureRecord; author?: Seat }
  | { kind: "infra"; error: string; model?: string }
  | { kind: "conflict"; files: string[]; model?: string };

async function failureHistory(ctx: RunContext, task: TaskSpec, failures: FailureRecord[], attempt: number): Promise<string | undefined> {
  if (!failures.length) return undefined;
  const raw = rawFailureHistory(failures);
  const withLines = (body: string) => [failureLines(failures), body].filter(Boolean).join("\n\n");
  if (!ctx.project.layered.config.summarize_failures || raw.length < 1500) return withLines(raw);
  const r = await ctx.invoker.invoke({
    role: "summarizer",
    schema: "failure_summary",
    prompt: failureSummaryPrompt(failures),
    cwd: ctx.project.stateDir,
    envKind: "throwaway",
    ids: ids(ctx, task.id, attempt),
    signal: ctx.signal,
  });
  return withLines(r.ok ? r.value.summary : raw.slice(-6000));
}

async function prepareEnv(ctx: RunContext, task: TaskSpec, attempt: number): Promise<{ env: WorkEnv; release?: () => void }> {
  const vcs = ctx.project.vcs;
  const sequentialInMain = task.kind === "engine" || !vcs.capabilities().cheapWorktrees;
  if (sequentialInMain) {
    if (ctx.mainLock.held) {
      ctx.bus.emit({ type: "studio.message", ...ids(ctx, task.id, attempt), data: { persona: "Hermes", text: hermes.lockWait(task.id, ctx.mainLock.owner ?? "another task"), raw: "lock.wait" } });
    }
    const release = await ctx.mainLock.acquire(task.id);
    ctx.bus.emit({ type: "lock.acquired", ...ids(ctx, task.id, attempt), data: { lock: "main-checkout" } });
    try {
      const env = await vcs.enterMain(ctx.run);
      await vcs.checkpoint(ctx.run, task.id, env);
      return {
        env,
        release: () => {
          release();
          ctx.bus.emit({ type: "lock.released", ...ids(ctx, task.id, attempt), data: { lock: "main-checkout" } });
        },
      };
    } catch (e) {
      release();
      throw e;
    }
  }
  const tip = await vcs.integrationTip(ctx.run);
  return { env: await vcs.createIsolatedEnv(tip, `${ctx.run.runId}-${task.id}-${attempt}`, "worktree") };
}

async function shelveEdits(ctx: RunContext, task: TaskSpec, env: WorkEnv, vcs: GitAdapter, files: string[], reason: "shelve" | "abort" | "rollback", attempt: number, agentFiles: string[]): Promise<{ ref: string; sha: string; command: string }> {
  const s = await vcs.shelve(ctx.run, task.id, env, files);
  const whole_files = files.filter((f) => agentFiles.includes(f));
  ctx.bus.emit({ type: "user.edits_shelved", actor: "user", ...ids(ctx, task.id, attempt), data: { ref: s.ref, sha: s.sha, command: s.command, files, whole_files, reason } });
  ctx.bus.emit({ type: "studio.message", ...ids(ctx, task.id, attempt), data: { persona: "Hermes", text: `Your edits to ${files.length} file(s) are saved on ${s.ref}. To get them back, run: ${s.command}`, raw: "user.edits_shelved" } });
  return s;
}

/** Engine rejection order: discard in-memory → restore files → reload → (caller releases lock). */
async function rollbackEnv(ctx: RunContext, task: TaskSpec, env: WorkEnv, attempt: number, reason: "abort" | "rollback" = "rollback", agentFiles: string[] = []): Promise<void> {
  const vcs = ctx.project.vcs;
  if (env.kind === "main") {
    const hook = { run: ctx.run.runId, task: task.id, signal: ctx.signal };
    // Save the user's edits first; if this throws nothing has been restored.
    const edits = [...new Set(ctx.userEdits.get(task.id) ?? [])];
    if (vcs instanceof GitAdapter && edits.length) await shelveEdits(ctx, task, env, vcs, edits, reason, attempt, agentFiles);
    ctx.userEdits.delete(task.id);
    let changed: string[] = [];
    if (vcs instanceof GitAdapter) {
      const now = await vcs.snapshotTree(env.dir);
      changed = await vcs.changedFiles(env.base, now).catch(() => []);
    }
    await ctx.project.editor.perform("revert_unsaved", hook);
    await vcs.restore(ctx.run, task.id, env);
    await ctx.project.editor.perform(vcs.capabilities().editorRestartOnSwitch ? "restart" : "reload", { ...hook, files: changed });
    await vcs.dropCheckpoint(ctx.run, task.id);
  } else {
    await vcs.removeEnv(env);
  }
  void attempt;
}

async function runAttempt(ctx: RunContext, task: TaskSpec, step: LadderStep, attempt: number, failures: FailureRecord[], priorAuthors: Seat[]): Promise<AttemptResult> {
  const vcs = ctx.project.vcs;
  const history = await failureHistory(ctx, task, failures, attempt);
  const { env, release } = await prepareEnv(ctx, task, attempt);
  const persona = personaFor(ctx.project.cast, { family: step.family, tier: step.tier, model: "" }, "display_only").name;
  // Studio lessons (user rejection feedback) have no files, so query them unfiltered.
  const journal = ctx.journals ? [...ctx.journals.linesFor(persona, { files: task.files_in_scope, kind: task.kind }), ...ctx.journals.linesFor("studio", {})] : [];
  let released = false;
  const releaseOnce = () => {
    if (!released && release) release();
    released = true;
  };
  ctx.bus.emit({ type: "attempt.started", ...ids(ctx, task.id, attempt), data: { tier: step.tier, family: step.family, effort: step.effort, reason: step.reason, env: env.kind, base: env.base } });
  try {
    const w = await ctx.invoker.invoke({
      role: "worker",
      schema: "worker_result",
      prompt: workerPrompt({
        task,
        request: ctx.request,
        failureHistory: history,
        scan: ctx.scan,
        journal,
      }),
      journal,
      overhead: { failure_history: history?.length ?? 0, scan: ctx.scan?.summary.length ?? 0 },
      cwd: env.dir,
      addDirs: ctx.addDirs,
      envKind: env.kind,
      task,
      resolve: { tier: step.tier, family: step.family, effort: step.effort },
      ids: ids(ctx, task.id, attempt),
      dims: { escalation_rung: step.rung, machine: ctx.bus.context.machine },
      signal: ctx.signal,
    });
    if (!w.ok && w.kind === "cancelled") {
      await rollbackEnv(ctx, task, env, attempt);
      throw new CancelledError();
    }
    if (!w.ok && (w.kind === "infra" || w.kind === "unsafe")) {
      await rollbackEnv(ctx, task, env, attempt);
      if (w.kind === "unsafe") throw new Error(w.error);
      return { kind: "infra", error: w.error, model: w.model?.id };
    }
    const author: Seat | undefined = w.model ? { model: w.model.id, cli: w.model.cli, family: w.model.family } : undefined;
    if (!w.ok) {
      await rollbackEnv(ctx, task, env, attempt);
      ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "rejected", reason: "invalid_result", error: w.error } });
      return { kind: "failed", author, failure: { attempt, model: w.model?.id ?? "?", tier: step.tier, diffStat: "", findings: [], failing: [], error: w.error, kind: "invalid_result" } };
    }
    const result: WorkerResult = w.value;
    if (result.status !== "done") {
      await rollbackEnv(ctx, task, env, attempt);
      ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "rejected", reason: `worker ${result.status}`, summary: result.summary } });
      const failure: FailureRecord = { attempt, model: w.model.id, tier: step.tier, diffStat: "", findings: [], failing: [], error: `worker reported ${result.status}: ${result.summary}`, kind: "worker_failed" };
      return { kind: result.status === "blocked" ? "blocked" : "failed", author, failure };
    }

    // User edits in the main checkout during an engine task: pause, no snapshot, ask.
    const edits = ctx.userEdits.get(task.id);
    if (env.kind === "main" && edits?.length) {
      const isGit = vcs instanceof GitAdapter;
      const uniq = [...new Set(edits)];
      const whole = uniq.filter((f) => result.files_changed.includes(f));
      const note = whole.length ? ` The agent also changed ${whole.join(", ")}: the shelf holds the whole file, including the agent's changes, and shelving reverts the agent's changes to ${whole.length === 1 ? "it" : "them"} too.` : "";
      const choice = await askUser(ctx, task.id, "user_edit", `You changed ${uniq.length} file(s) in the main checkout while ${task.id} was running: ${uniq.slice(0, 10).join(", ")}${isGit ? note : ""}`, isGit ? ["keep", "shelve", "abort"] : ["keep", "abort"]);
      let ref: string | undefined;
      if (choice === "shelve" && isGit) {
        ({ ref } = await shelveEdits(ctx, task, env, vcs, uniq, "shelve", attempt, result.files_changed));
        await vcs.revertFiles(ctx.run, task.id, env, uniq);
        await ctx.project.editor.perform("reload", { run: ctx.run.runId, task: task.id, signal: ctx.signal, files: uniq });
        ctx.userEdits.delete(task.id);
      }
      ctx.bus.emit({ type: "user.edit_detected", actor: "user", ...ids(ctx, task.id, attempt), data: { files: uniq, choice, ...(ref ? { ref } : {}) } });
      if (choice === "abort") {
        await rollbackEnv(ctx, task, env, attempt, "abort", result.files_changed);
        throw new CancelledError("task aborted after user edits");
      }
    }

    if (env.kind === "main") await ctx.project.editor.perform("save_all", { run: ctx.run.runId, task: task.id, signal: ctx.signal });
    const seats = [...priorAuthors, author!];
    const candidate = await vcs.snapshotCandidate(ctx.run, task.id, attempt, env, commitMessage(ctx, task, result.summary, seats, []));
    const diff = await vcs.diff(env.base, candidate);
    const files = await vcs.changedFiles(env.base, candidate);
    if (env.kind !== "main") await vcs.removeEnv(env);

    const review = await reviewCandidate(ctx, task, attempt, candidate, result, diff, seats, step);
    if (review.kind === "cancelled") {
      if (env.kind === "main") await rollbackEnv(ctx, task, env, attempt);
      throw new CancelledError();
    }
    if (review.kind !== "accept") {
      if (env.kind === "main") await rollbackEnv(ctx, task, env, attempt);
      ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "rejected", reason: review.kind, candidate } });
      return {
        kind: "failed",
        author,
        failure: { attempt, model: w.model.id, tier: step.tier, diffStat: files.join(", "), findings: review.findings, failing: review.checks.filter((c) => c.exit_code !== 0), kind: review.kind === "checks_failed" ? "checks_failed" : "rejected" },
      };
    }

    // Accepted → merge into the run integration (moved-base policy for parallel code tasks).
    const merged = await mergeVerified(ctx, task, attempt, candidate, result, seats, review.reviewers, step, env.kind === "main");
    if (merged.kind === "conflict") return { kind: "conflict", files: merged.files, model: w.model.id };
    if (merged.kind === "failed") {
      ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "rejected", reason: "rebased verification failed" } });
      return { kind: "failed", author, failure: { attempt, model: w.model.id, tier: step.tier, diffStat: files.join(", "), findings: merged.findings, failing: merged.checks, kind: "rejected" } };
    }
    if (env.kind === "main") {
      await vcs.dropCheckpoint(ctx.run, task.id);
      ctx.userEdits.delete(task.id);
    }
    ctx.bus.emit({ type: "attempt.resolved", ...ids(ctx, task.id, attempt), data: { outcome: "accepted", candidate, merged: merged.sha } });
    ctx.bus.emit({ type: "task.finished", ...ids(ctx, task.id, attempt), data: { status: "merged", sha: merged.sha, reviewed: candidate, attempts: attempt } });
    const m: MergedTask = { task, sha: merged.sha, reviewedSha: candidate, authors: seats, reviewers: review.reviewers, attempts: attempt };
    return { kind: "merged", merged: m };
  } catch (e) {
    if (env.kind !== "main") await vcs.removeEnv(env).catch(() => {});
    throw e;
  } finally {
    releaseOnce();
  }
}

type ReviewOutcome =
  | { kind: "accept"; findings: Finding[]; checks: CheckOutput[]; reviewers: Seat[] }
  | { kind: "reject" | "checks_failed"; findings: Finding[]; checks: CheckOutput[]; reviewers: Seat[] }
  | { kind: "cancelled" };

/** Cross-family task review of an immutable candidate, with real check output. */
export async function reviewCandidate(
  ctx: RunContext,
  task: TaskSpec,
  attempt: number,
  candidate: string,
  result: WorkerResult,
  diff: string,
  authors: Seat[],
  step: LadderStep | undefined,
  note?: string,
): Promise<ReviewOutcome> {
  const vcs = ctx.project.vcs;
  const families = [...new Set(authors.map((a) => a.family))];
  const cfg = ctx.project.layered.config;
  const large = step?.tier === "frontier" || (task.risk !== undefined && task.risk !== "");
  // Engine reviews that need the editor run in the main checkout on Claude (read-only editor MCP);
  // otherwise the reviewer gets a throwaway worktree created from the candidate ref.
  const otherFamilies = families.length > 1 ? ["claude", "gemini"] : ["claude", "gemini"].filter((f) => !families.includes(f as Family));
  const inMain = task.kind === "engine" && otherFamilies.includes("claude") && ctx.project.editor.attached;
  let env: WorkEnv;
  if (inMain) env = { dir: vcs.root, base: candidate, kind: "main" };
  else if (vcs.capabilities().cheapWorktrees) env = await vcs.createIsolatedEnv(candidate, `review-${task.id}-${attempt}`, "throwaway");
  else env = { dir: vcs.root, base: candidate, kind: "main" };
  try {
    const checks = await runChecks(ctx, task.checks ?? [], env.dir, task.id, attempt);
    const r = await ctx.invoker.invoke({
      role: "reviewer",
      schema: "task_review",
      prompt: reviewPrompt({
        request: ctx.request,
        task,
        result,
        diff,
        checks,
        rebasedNote: note,
        editorNote: task.kind === "engine" && !inMain ? "Editor inspection is not available for this review; judge from files and check output." : undefined,
      }),
      cwd: env.dir,
      addDirs: ctx.addDirs,
      envKind: env.kind === "main" ? "main" : "throwaway",
      task,
      requireCli: inMain ? "claude" : undefined,
      readOnlyEditor: inMain,
      resolve: { authors: families, large },
      ids: ids(ctx, task.id, attempt),
      signal: ctx.signal,
    });
    if (!r.ok && r.kind === "cancelled") return { kind: "cancelled" };
    const reviewers: Seat[] = r.model ? [{ model: r.model.id, cli: r.model.cli, family: r.model.family }] : [];
    const checksFailed = checks.some((c) => c.exit_code !== 0);
    let verdict: "accept" | "reject" = "reject";
    let findings: Finding[] = [];
    if (r.ok) {
      findings = r.value.findings;
      // Any blocker means reject, whatever the verdict field says.
      verdict = r.value.verdict === "accept" && !findings.some((f) => f.severity === "blocker") ? "accept" : "reject";
    } else {
      findings = [{ severity: "blocker", rationale: `review did not complete: ${r.error}` }];
    }
    ctx.bus.emit({
      type: "review.verdict",
      actor: "agent:reviewer",
      ...ids(ctx, task.id, attempt),
      data: { verdict, findings, summary: r.ok ? r.value.summary : r.error, candidate, reviewer: reviewers[0], checks: checks.map((c) => ({ preset: c.preset, exit_code: c.exit_code })), in_main: inMain, persona: r.persona },
    });
    void cfg;
    if (checksFailed) return { kind: "checks_failed", findings, checks, reviewers };
    return { kind: verdict === "accept" ? "accept" : "reject", findings, checks, reviewers };
  } finally {
    if (env.kind !== "main") await vcs.removeEnv(env);
  }
}

/**
 * Merges an accepted candidate. If the integration ref moved, the rebased
 * form is re-verified (presets; plus a quick cross-family review when files
 * overlap) before it is merged: nothing is merged that wasn't verified in the
 * form it is merged.
 */
async function mergeVerified(
  ctx: RunContext,
  task: TaskSpec,
  attempt: number,
  candidate: string,
  result: WorkerResult,
  authors: Seat[],
  reviewers: Seat[],
  step: LadderStep,
  holdsMainLock: boolean,
): Promise<{ kind: "merged"; sha: string } | { kind: "conflict"; files: string[] } | { kind: "failed"; findings: Finding[]; checks: CheckOutput[] }> {
  const vcs = ctx.project.vcs;
  let current = candidate;
  for (let round = 1; round <= 5; round++) {
    // Merging into the integration ref waits for the main-checkout lock when the main checkout has it checked out.
    const needLock = !holdsMainLock && ctx.run.mainSwitched;
    const releaseMain = needLock ? await ctx.mainLock.acquire(`${task.id} (merge)`) : undefined;
    const releaseMerge = await ctx.mergeLock.acquire(task.id);
    let res;
    try {
      res = await vcs.mergeCandidate(ctx.run, current, commitMessage(ctx, task, result.summary, authors, reviewers), { taskId: task.id, attempt });
    } finally {
      releaseMerge();
      releaseMain?.();
    }
    if (res.status === "merged") return { kind: "merged", sha: res.sha };
    if (res.status === "conflict") {
      if (ctx.project.yaml.conflicts === "ask_user") {
        const c = await askUser(ctx, task.id, "merge_conflict", `Candidate for ${task.id} conflicts with work merged meanwhile: ${res.files.join(", ")}`, ["new_attempt", "abort"]);
        if (c === "abort") throw new CancelledError("aborted on merge conflict");
      }
      return { kind: "conflict", files: res.files };
    }
    // Rebased: store under its own ref and verify in this form.
    if (vcs instanceof GitAdapter) await vcs.storeRebased(ctx.run, task.id, attempt, res.rebased, round);
    ctx.bus.emit({ type: "vcs.action", ...ids(ctx, task.id, attempt), data: { action: "moved_base", reviewed: current, rebased: res.rebased, overlap: res.overlap } });
    const env = vcs.capabilities().cheapWorktrees ? await vcs.createIsolatedEnv(res.rebased, `verify-${task.id}-${attempt}`, "throwaway") : undefined;
    try {
      const checks = env ? await runChecks(ctx, task.checks ?? [], env.dir, task.id, attempt) : [];
      if (checks.some((c) => c.exit_code !== 0)) return { kind: "failed", findings: [], checks };
      if (res.overlap.length) {
        const diff = await vcs.diff(res.onto, res.rebased);
        const rv = await reviewCandidate(ctx, task, attempt, res.rebased, result, diff, authors, step, `This is the accepted change rebased onto newer work; files overlapping with that work: ${res.overlap.join(", ")}. Check only that the rebase kept it correct.`);
        if (rv.kind === "cancelled") throw new CancelledError();
        if (rv.kind !== "accept") return { kind: "failed", findings: rv.findings, checks: rv.checks };
      }
    } finally {
      if (env) await vcs.removeEnv(env);
    }
    current = res.rebased;
  }
  return { kind: "conflict", files: ["integration kept moving"] };
}

export async function askUser(ctx: RunContext, task: string | undefined, kind: string, message: string, choices: string[]): Promise<string> {
  const approvalId = newId("ask");
  ctx.bus.emit({ type: "approval.requested", ...ids(ctx, task), data: { approvalId, kind, message, choices } });
  const r = await ctx.bus.waitForResponse(approvalId, ctx.signal).catch(() => {
    throw new CancelledError();
  });
  const choice = r.type === "approval.granted" ? (r.choice ?? choices[0]!) : r.type === "approval.denied" ? (choices.includes("abort") ? "abort" : choices.at(-1)!) : choices[0]!;
  ctx.bus.emit({ type: r.type === "approval.denied" ? "approval.denied" : "approval.granted", actor: "user", ...ids(ctx, task), data: { approvalId, kind, choice } });
  return choice;
}
