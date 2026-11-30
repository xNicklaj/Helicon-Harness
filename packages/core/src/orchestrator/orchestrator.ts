import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventBus } from "../events/bus.js";
import type { HarnessEvent } from "../events/types.js";
import { checkPlanGraph, type Family, type FinalReview, type Plan, type PlanReview, type RouteDecision, type ScanSummary, type TaskSpec, validate } from "../schemas/index.js";
import type { CliRunner } from "../runners/types.js";
import type { CliName } from "../schemas/index.js";
import { AccountPool } from "../scheduler/accounts.js";
import { OwnedLock } from "../util/async.js";
import { newId } from "../util/ids.js";
import type { WorkEnv } from "../vcs/adapter.js";
import { CancelledError, ids, type MergedTask, type RunContext } from "./context.js";
import { renderAttachments, stageAttachments } from "./attachments.js";
import { RoleInvoker } from "./invoker.js";
import { finalReviewPrompt, followupPrompt, planPrompt, planReviewPrompt, routePrompt, scanPrompt } from "./prompts.js";
import type { Project } from "./project.js";
import { askUser, runChecks, runTask, type TaskOutcome } from "./task-loop.js";
import { Journals } from "../personas/journal.js";
import { executeDag } from "../scheduler/dag.js";
import { hermes } from "../personas/personas.js";

export interface RunRequestInput {
  prompt: string;
  attachments?: string[];
  /** The user's own MCP servers, by name, that roles with tools may use in this run (default none). */
  mcpServers?: string[];
  /** Per-run override layer (not saved). */
  override?: unknown;
}

export interface RunSummary {
  runId: string;
  status: "promoted" | "rolled_back" | "refused" | "cancelled" | "failed";
  merged: string[];
  failed: string[];
  sha?: string;
  error?: string;
  tokens: TokenSummary;
}

export interface TokenSummary {
  total: number;
  byRole: Record<string, number>;
  byModel: Record<string, number>;
  wasted: number;
  cacheReadRatio: number;
}

/**
 * Deterministic run loop. The orchestrator itself makes no model calls: every
 * model step is dispatched as a role through the RoleInvoker.
 */
export class Orchestrator {
  readonly pool: AccountPool;
  readonly invoker: RoleInvoker;
  private controllers = new Map<string, AbortController>();
  private contexts = new Map<string, RunContext>();
  readonly journals: Journals;

  constructor(
    readonly project: Project,
    readonly bus: EventBus,
    runners: Record<CliName, CliRunner>,
    opts: { pool?: AccountPool } = {},
  ) {
    this.pool = opts.pool ?? new AccountPool(project.layered.config.accounts, bus);
    this.invoker = new RoleInvoker(project, bus, runners, this.pool);
    this.journals = new Journals(join(project.stateDir, "journals"));
    this.journals.attach(bus);
    bus.onResponse((r) => {
      if (r.type === "cancel") {
        for (const [run, c] of this.controllers) if (!r.run || r.run === run) c.abort(new CancelledError(r.reason));
      }
    });
  }

  /** Called by the UI's main-checkout watcher (§3 "Your edits during a run"). */
  reportUserEdit(runId: string, taskId: string, files: string[]): void {
    const ctx = this.contexts.get(runId);
    if (!ctx) return;
    ctx.userEdits.set(taskId, [...(ctx.userEdits.get(taskId) ?? []), ...files]);
  }

  /** Which task currently holds the main checkout (status bar indicator). */
  mainCheckoutOwner(): string | undefined {
    for (const c of this.contexts.values()) if (c.mainLock.owner) return c.mainLock.owner;
    return undefined;
  }

  async run(input: RunRequestInput): Promise<RunSummary> {
    const runId = newId("run");
    const p = this.project;
    const controller = new AbortController();
    this.controllers.set(runId, controller);
    const usage: HarnessEvent[] = [];
    const resolved: Record<string, string> = {};
    const kinds = new Map<string, string>();
    const unsub = this.bus.subscribe((e) => {
      if (e.run !== runId) return;
      if (e.type === "usage.recorded") usage.push(e);
      if (e.type === "attempt.resolved") resolved[`${e.task}#${e.attempt}`] = String(e.data.outcome);
      if (e.type === "task.queued") kinds.set(String(e.task), String((e.data.spec as TaskSpec).kind));
      if (e.type === "task.finished" && e.data.status === "merged") this.checkBudget(runId, String(e.task), kinds.get(String(e.task)) ?? "code", usage);
    });
    const summary = (status: RunSummary["status"], extra: Partial<RunSummary> = {}): RunSummary => ({
      runId,
      status,
      merged: [],
      failed: [],
      tokens: tokenSummary(usage, resolved),
      ...extra,
    });

    this.bus.emit({ type: "run.started", actor: "user", run: runId, data: { prompt: input.prompt, attachments: input.attachments ?? [], mcp_servers: input.mcpServers ?? [], override: input.override, provenance: p.layered.provenance } });
    let run;
    try {
      run = await p.vcs.createRun(runId, { snapshotDirty: p.layered.config.dirty_tree === "snapshot" });
    } catch (e) {
      this.bus.emit({ type: "run.finished", run: runId, data: { status: "refused", error: (e as Error).message } });
      unsub();
      return summary("refused", { error: (e as Error).message });
    }
    let request = input.prompt;
    let addDirs: string[] | undefined;
    if (input.attachments?.length) {
      const destDir = join(p.stateDir, "runs", runId, "attachments");
      const entries = stageAttachments(input.attachments, { projectRoot: p.vcs.root, destDir });
      for (const e of entries) if (e.error !== undefined) this.bus.emit({ type: "warning", run: runId, data: { message: `attachment unreadable: ${e.original} (${e.error})` } });
      request = `${input.prompt}\n\n${renderAttachments(entries)}`;
      if (entries.some((e) => e.staged)) addDirs = [destDir];
    }
    const ctx: RunContext = {
      project: p,
      bus: this.bus,
      invoker: this.invoker,
      run,
      request,
      addDirs,
      mainLock: new OwnedLock(),
      mergeLock: new OwnedLock(),
      checkLock: new OwnedLock(),
      signal: controller.signal,
      merged: new Map(),
      userEdits: new Map(),
      journals: this.journals,
    };
    this.contexts.set(runId, ctx);
    this.invoker.selectedMcp.set(runId, input.mcpServers ?? []);
    this.bus.emit({ type: "vcs.action", run: runId, data: { action: "run.base", base: run.base, target: run.targetBranch, target_sha: run.targetSha, integration: run.integrationRef } });

    try {
      const route = await this.route(ctx);
      ctx.scan = await this.scanProject(ctx);
      let tasks = await this.planAndApprove(ctx, route);
      if (!tasks) {
        await this.rollback(ctx, "plan rejected");
        return summary("rolled_back");
      }
      let outcomes = await this.execute(ctx, tasks);
      let final: FinalReview | undefined;
      const maxFollow = p.layered.config.final_review.max_followup_rounds;
      for (let round = 0; ; round++) {
        const fr = ctx.merged.size ? await this.finalReview(ctx, tasks) : {};
        final = fr.review;
        const blockers = final?.findings.filter((f) => f.severity === "blocker") ?? [];
        const choices = blockers.length && round < maxFollow ? ["approve", "reject", "followup"] : ["approve", "reject"];
        const decision = await this.requestResultApproval(ctx, tasks, outcomes, final, choices, usage, resolved, fr.failure);
        if (decision.choice === "followup") {
          const extra = await this.followups(ctx, tasks, final!);
          if (extra.length) {
            tasks = [...tasks, ...extra];
            const more = await this.execute(ctx, extra);
            outcomes = new Map([...outcomes, ...more]);
          }
          continue;
        }
        if (decision.choice !== "approve") {
          await this.rollback(ctx, decision.feedback ?? "result rejected", decision.feedback);
          return summary("rolled_back", { merged: [...ctx.merged.keys()], failed: failedIds(outcomes) });
        }
        break;
      }
      const promoted = await this.promote(ctx);
      if (!promoted.ok) {
        await this.rollback(ctx, promoted.error);
        return summary("rolled_back", { error: promoted.error, merged: [...ctx.merged.keys()], failed: failedIds(outcomes) });
      }
      this.journals.recordRun(this.bus, runId, "accepted", ctx);
      this.bus.emit({ type: "run.finished", run: runId, data: { status: "promoted", sha: promoted.sha, tokens: tokenSummary(usage, resolved) } });
      return summary("promoted", { sha: promoted.sha, merged: [...ctx.merged.keys()], failed: failedIds(outcomes) });
    } catch (e) {
      const cancelled = e instanceof CancelledError || controller.signal.aborted;
      await this.rollback(ctx, cancelled ? "cancelled" : (e as Error).message).catch((err) =>
        this.bus.emit({ type: "error", run: runId, data: { message: `rollback failed: ${(err as Error).message}` } }),
      );
      if (!cancelled) this.bus.emit({ type: "error", run: runId, data: { message: (e as Error).message, stack: (e as Error).stack } });
      return summary(cancelled ? "cancelled" : "failed", { error: (e as Error).message, merged: [...ctx.merged.keys()] });
    } finally {
      unsub();
      this.controllers.delete(runId);
      this.contexts.delete(runId);
      this.invoker.selectedMcp.delete(runId);
    }
  }

  /**
   * Soft budget (§7a Totals): Hermes warns when a task used well above the
   * usual tokens for its kind. Warning only; never stops a run.
   */
  private checkBudget(runId: string, task: string, kind: string, usage: HarnessEvent[]): void {
    const total = usage.filter((e) => e.task === task).reduce((a, e) => a + Number(e.data.input_tokens ?? 0) + Number(e.data.output_tokens ?? 0), 0);
    const file = join(this.project.stateDir, "token-stats.json");
    const stats: Record<string, number[]> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const prev = stats[kind] ?? [];
    if (prev.length >= 3) {
      const sorted = [...prev].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const factor = this.project.layered.config.soft_budget_factor ?? 2;
      if (median > 0 && total > factor * median) {
        const ratio = total / median;
        this.bus.emit({ type: "warning", run: runId, task, data: { message: `task used ${total} tokens, ${ratio.toFixed(1)}x the usual ${median} for ${kind} tasks`, budget: true } });
        this.bus.emit({ type: "studio.message", run: runId, task, data: { persona: "Hermes", text: hermes.budget(ratio, kind), raw: "warning" } });
      }
    }
    stats[kind] = [...prev, total].slice(-50);
    writeFileSync(file, JSON.stringify(stats));
  }

  /** Read-only roles run in a throwaway worktree at the run base when worktrees are cheap. */
  private async withThrowaway<T>(ctx: RunContext, at: string, name: string, fn: (env: WorkEnv) => Promise<T>): Promise<T> {
    const vcs = this.project.vcs;
    if (!vcs.capabilities().cheapWorktrees) return fn({ dir: vcs.root, base: at, kind: "main" });
    const env = await vcs.createIsolatedEnv(at, `${ctx.run.runId}-${name}`, "throwaway");
    try {
      return await fn(env);
    } finally {
      await vcs.removeEnv(env);
    }
  }

  private async route(ctx: RunContext): Promise<RouteDecision> {
    const r = await this.invoker.invoke({ role: "router", schema: "route", prompt: routePrompt(ctx.request), cwd: this.project.stateDir, envKind: "throwaway", ids: ids(ctx), signal: ctx.signal });
    if (!r.ok && r.kind === "cancelled") throw new CancelledError();
    const decision: RouteDecision = r.ok ? r.value : { complexity: "normal", planning_tier: "frontier", rationale: `router failed (${r.error}); defaulting to frontier planning` };
    this.bus.emit({ type: "route.decided", actor: "agent:router", run: ctx.run.runId, data: { ...decision, model: r.ok ? r.model.id : undefined } });
    return decision;
  }

  private async scanProject(ctx: RunContext): Promise<ScanSummary | undefined> {
    const cacheDir = join(this.project.stateDir, "scan-cache");
    const file = join(cacheDir, `${ctx.run.base}.json`);
    if (existsSync(file)) {
      const cached = JSON.parse(readFileSync(file, "utf8")) as ScanSummary;
      this.bus.emit({ type: "scan.completed", run: ctx.run.runId, data: { cached: true, sha: ctx.run.base, ...cached } });
      return cached;
    }
    const r = await this.withThrowaway(ctx, ctx.run.base, "scan", (env) =>
      this.invoker.invoke({ role: "scanner", schema: "scan", prompt: scanPrompt(), cwd: env.dir, envKind: "throwaway", ids: ids(ctx), signal: ctx.signal }),
    );
    if (!r.ok) {
      if (r.kind === "cancelled") throw new CancelledError();
      this.bus.emit({ type: "warning", run: ctx.run.runId, data: { message: `project scan failed: ${r.error}` } });
      return undefined;
    }
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(file, JSON.stringify(r.value));
    this.bus.emit({ type: "scan.completed", actor: "agent:scanner", run: ctx.run.runId, data: { cached: false, sha: ctx.run.base, model: r.model.id, ...r.value } });
    return r.value;
  }

  private async invokePlanner(ctx: RunContext, tier: RouteDecision["planning_tier"], prompt: string): Promise<{ plan: Plan; family: Family }> {
    for (let tries = 0; tries < 3; tries++) {
      const r = await this.withThrowaway(ctx, ctx.run.base, "plan", (env) =>
        this.invoker.invoke({ role: "planner", schema: "plan", prompt, cwd: env.dir, addDirs: ctx.addDirs, envKind: "throwaway", resolve: { tier }, ids: ids(ctx), signal: ctx.signal }),
      );
      if (!r.ok) {
        if (r.kind === "cancelled") throw new CancelledError();
        if (tries === 2) throw new Error(`planner failed: ${r.error}`);
        continue;
      }
      const errs = checkPlanGraph(r.value.tasks);
      if (errs.length) {
        prompt += `\n\nYour previous plan was invalid: ${errs.join("; ")}. Fix it.`;
        continue;
      }
      return { plan: r.value, family: r.model.family };
    }
    throw new Error("planner produced no valid plan");
  }

  /** Plan, plan review (max N rounds, cross-family), user approval. Returns undefined if the user rejects. */
  private async planAndApprove(ctx: RunContext, route: RouteDecision): Promise<TaskSpec[] | undefined> {
    const cfg = this.project.layered.config;
    const presets = Object.keys(this.project.presets);
    if (route.complexity === "trivial" && route.single_task) {
      const t: TaskSpec = { id: "task-01", depends_on: [], tier: "fast", ...route.single_task, checks: presets.filter((x) => x === "tests" || x === "lint") };
      if (validate("task_spec", t).ok) {
        const ok = await this.approvePlan(ctx, [t], undefined, [], []);
        if (ok.approved) return ok.tasks;
        if (!ok.feedback) return undefined;
      }
    }
    let answers: Record<string, string> = {};
    let feedback: string | undefined;
    for (let replan = 0; replan < 4; replan++) {
      const journal = [...this.journals.linesFor("Calliope", {}), ...this.journals.linesFor("studio", {})];
      let { plan, family } = await this.invokePlanner(ctx, route.planning_tier, planPrompt({ request: ctx.request, scan: ctx.scan, presets, answers, feedback, journal }));
      // Clarifying questions first.
      let qRounds = 0;
      while (plan.questions.length && qRounds++ < 3) {
        const approvalId = newId("q");
        this.bus.emit({ type: "question.asked", run: ctx.run.runId, data: { approvalId, questions: plan.questions } });
        this.bus.emit({ type: "approval.requested", run: ctx.run.runId, data: { approvalId, kind: "questions", questions: plan.questions } });
        const resp = await this.bus.waitForResponse(approvalId, ctx.signal).catch(() => {
          throw new CancelledError();
        });
        if (resp.type === "answer.given") answers = { ...answers, ...resp.answers };
        else if (resp.type === "approval.denied") return undefined;
        this.bus.emit({ type: "answer.given", actor: "user", run: ctx.run.runId, data: { approvalId, answers } });
        ({ plan, family } = await this.invokePlanner(ctx, route.planning_tier, planPrompt({ request: ctx.request, scan: ctx.scan, presets, answers, feedback, journal })));
      }
      this.bus.emit({ type: "plan.proposed", actor: "agent:planner", run: ctx.run.runId, data: { round: 0, tasks: plan.tasks, notes: plan.notes } });

      let lastReview: PlanReview | undefined;
      const declined: Plan["declined"] = [];
      for (let round = 1; round <= cfg.plan_review.max_rounds; round++) {
        const rv = await this.withThrowaway(ctx, ctx.run.base, "plan-review", (env) =>
          this.invoker.invoke({
            role: "plan_reviewer",
            schema: "plan_review",
            prompt: planReviewPrompt(ctx.request, plan.tasks, ctx.scan),
            cwd: env.dir,
            addDirs: ctx.addDirs,
            envKind: "throwaway",
            resolve: { authors: [family], large: route.complexity === "large" },
            ids: ids(ctx),
            signal: ctx.signal,
          }),
        );
        if (!rv.ok) {
          if (rv.kind === "cancelled") throw new CancelledError();
          this.bus.emit({ type: "warning", run: ctx.run.runId, data: { message: `plan review failed: ${rv.error}` } });
          break;
        }
        lastReview = rv.value;
        this.bus.emit({ type: "plan.reviewed", actor: "agent:plan_reviewer", run: ctx.run.runId, data: { round, ...rv.value, reviewer: rv.model.id, persona: rv.persona } });
        if (!rv.value.findings.some((f) => f.severity === "blocker") || round === cfg.plan_review.max_rounds) {
          if (!rv.value.findings.length) lastReview = undefined;
          break;
        }
        const revised = await this.invokePlanner(ctx, route.planning_tier, planPrompt({ request: ctx.request, scan: ctx.scan, presets, answers, feedback, journal, previous: plan.tasks, review: rv.value }));
        plan = revised.plan;
        family = revised.family;
        declined.push(...(plan.declined ?? []));
        lastReview = undefined;
        this.bus.emit({ type: "plan.proposed", actor: "agent:planner", run: ctx.run.runId, data: { round, tasks: plan.tasks, declined: plan.declined } });
      }
      const unresolved = lastReview?.findings.filter((f) => f.severity === "blocker") ?? [];
      const ok = await this.approvePlan(ctx, plan.tasks, lastReview, unresolved, declined);
      if (ok.approved) return ok.tasks;
      if (!ok.feedback) return undefined;
      feedback = ok.feedback;
    }
    return undefined;
  }

  private async approvePlan(ctx: RunContext, tasks: TaskSpec[], review: PlanReview | undefined, unresolved: PlanReview["findings"], declined: NonNullable<Plan["declined"]>): Promise<{ approved: true; tasks: TaskSpec[] } | { approved: false; feedback?: string }> {
    const approvalId = newId("plan");
    this.bus.emit({ type: "approval.requested", run: ctx.run.runId, data: { approvalId, kind: "plan", tasks, review, unresolved, declined } });
    const r = await this.bus.waitForResponse(approvalId, ctx.signal).catch(() => {
      throw new CancelledError();
    });
    if (r.type === "approval.granted") {
      // The user may resolve open alternatives by editing the plan.
      let final = tasks;
      const edited = r.data?.tasks;
      if (Array.isArray(edited)) {
        const okAll = edited.every((t) => validate("task_spec", t).ok) && checkPlanGraph(edited as TaskSpec[]).length === 0;
        if (okAll) final = edited as TaskSpec[];
      }
      this.bus.emit({ type: "plan.approved", actor: "user", run: ctx.run.runId, data: { approvalId, tasks: final, edited: final !== tasks } });
      return { approved: true, tasks: final };
    }
    const feedback = r.type === "approval.denied" ? r.feedback : undefined;
    this.bus.emit({ type: "approval.denied", actor: "user", run: ctx.run.runId, data: { approvalId, kind: "plan", feedback } });
    return { approved: false, feedback };
  }

  private async execute(ctx: RunContext, tasks: TaskSpec[]): Promise<Map<string, TaskOutcome>> {
    const cfg = this.project.layered.config;
    const parallel = this.project.vcs.capabilities().cheapWorktrees ? cfg.parallel_code_tasks : 1;
    for (const t of tasks) this.bus.emit({ type: "task.queued", run: ctx.run.runId, task: t.id, data: { spec: t } });
    const preMerged = new Set(ctx.merged.keys());
    return executeDag(tasks, {
      parallel,
      isDone: (id) => preMerged.has(id),
      signal: ctx.signal,
      run: async (task) => {
        let out = await runTask(ctx, task);
        if (out.status === "exhausted") out = await this.onExhausted(ctx, task, out);
        if (out.status === "merged") ctx.merged.set(task.id, out.merged);
        return out;
      },
      onSkip: (task, reason) => this.bus.emit({ type: "task.finished", run: ctx.run.runId, task: task.id, data: { status: "skipped", reason } }),
    });
  }

  /** Top of the ladder failed: back to the orchestrator (one re-spec) or to the user. */
  private async onExhausted(ctx: RunContext, task: TaskSpec, out: Extract<TaskOutcome, { status: "exhausted" }>): Promise<TaskOutcome> {
    const cfg = this.project.layered.config;
    if (cfg.escalation.on_exhausted === "orchestrator" && !task.id.endsWith("-respec")) {
      const prompt = planPrompt({
        request: ctx.request,
        scan: ctx.scan,
        presets: Object.keys(this.project.presets),
        previous: [task],
        feedback: `Task ${task.id} failed on every model of the escalation ladder. Failures:\n${out.failures.map((f) => `- ${f.model}: ${f.error ?? f.findings.map((x) => x.rationale).join("; ")}`).join("\n")}\nRewrite it as exactly ONE task with id "${task.id}-respec" and depends_on: [] (the harness restores its dependencies) that is achievable, or return no tasks if it cannot be done.`,
      });
      const { plan } = await this.invokePlanner(ctx, "frontier", prompt).catch(() => ({ plan: { tasks: [], questions: [] } as Plan }));
      const re = plan.tasks.find((t) => t.id === `${task.id}-respec`) ?? plan.tasks[0];
      if (re) {
        const spec: TaskSpec = { ...re, id: `${task.id}-respec`, depends_on: task.depends_on };
        this.bus.emit({ type: "plan.proposed", actor: "agent:planner", run: ctx.run.runId, task: task.id, data: { respec: spec } });
        const r2 = await runTask(ctx, spec);
        if (r2.status !== "exhausted") return r2;
      }
    }
    const choice = await askUser(ctx, task.id, "task_exhausted", `Task ${task.id} failed on every model of the escalation ladder.`, ["skip", "retry", "abort"]);
    if (choice === "retry") return runTask(ctx, task);
    if (choice === "abort") throw new CancelledError("aborted by user");
    return { status: "skipped", reason: "exhausted; skipped by user" };
  }

  private majorityFamily(ctx: RunContext): Family {
    const count: Record<Family, number> = { claude: 0, gemini: 0 };
    for (const m of ctx.merged.values()) for (const a of m.authors) count[a.family]++;
    return count.gemini > count.claude ? "gemini" : "claude";
  }

  private async finalReview(ctx: RunContext, tasks: TaskSpec[]): Promise<{ review?: FinalReview; failure?: string }> {
    const vcs = this.project.vcs;
    const tip = await vcs.integrationTip(ctx.run);
    const diff = await vcs.diff(ctx.run.base, tip);
    const checkNames = [...new Set(tasks.flatMap((t) => t.checks ?? []))];
    const r = await this.withThrowaway(ctx, tip, "final-review", async (env) => {
      const checks = await runChecks(ctx, checkNames, env.dir);
      const call = () => this.invoker.invoke({
        role: "final_reviewer",
        schema: "final_review",
        prompt: finalReviewPrompt({ request: ctx.request, tasks, diff, checks }),
        cwd: env.dir,
        addDirs: ctx.addDirs,
        envKind: "throwaway",
        resolve: { authors: [this.majorityFamily(ctx)], large: tasks.length > 3 },
        ids: ids(ctx),
        signal: ctx.signal,
      });
      let res = await call();
      if (!res.ok && res.kind === "infra") {
        this.bus.emit({ type: "warning", run: ctx.run.runId, data: { message: `final review failed (infrastructure), retrying once: ${res.error}` } });
        res = await call();
      }
      return { res, checks };
    });
    if (!r.res.ok) {
      if (r.res.kind === "cancelled") throw new CancelledError();
      this.bus.emit({ type: "warning", run: ctx.run.runId, data: { message: `final review failed: ${r.res.error}` } });
      return { failure: r.res.error };
    }
    this.bus.emit({ type: "final_review.completed", actor: "agent:final_reviewer", run: ctx.run.runId, data: { ...r.res.value, reviewer: r.res.model.id, persona: r.res.persona, checks: r.checks.map((c) => ({ preset: c.preset, exit_code: c.exit_code })), integration: tip } });
    return { review: r.res.value };
  }

  private async followups(ctx: RunContext, tasks: TaskSpec[], review: FinalReview): Promise<TaskSpec[]> {
    const { plan } = await this.invokePlanner(ctx, "strong", followupPrompt(ctx.request, tasks, review));
    const existing = new Set(tasks.map((t) => t.id));
    const extra = plan.tasks.filter((t) => !existing.has(t.id)).map((t) => ({ ...t, depends_on: t.depends_on.filter((d) => !existing.has(d)) }));
    this.bus.emit({ type: "plan.proposed", actor: "agent:planner", run: ctx.run.runId, data: { followups: extra } });
    return extra;
  }

  private async requestResultApproval(ctx: RunContext, tasks: TaskSpec[], outcomes: Map<string, TaskOutcome>, final: FinalReview | undefined, choices: string[], usage: HarnessEvent[], resolved: Record<string, string>, finalReviewError?: string): Promise<{ choice: string; feedback?: string }> {
    const vcs = this.project.vcs;
    const tip = await vcs.integrationTip(ctx.run);
    const files = await vcs.changedFiles(ctx.run.base, tip);
    const approvalId = newId("result");
    this.bus.emit({
      type: "approval.requested",
      run: ctx.run.runId,
      data: {
        approvalId,
        kind: "result",
        choices,
        base: ctx.run.base,
        integration: tip,
        files,
        tasks: tasks.map((t) => ({ id: t.id, goal: t.goal, outcome: outcomes.get(t.id)?.status ?? "not_run", sha: ctx.merged.get(t.id)?.sha, attempts: ctx.merged.get(t.id)?.attempts })),
        final_review: final,
        final_review_error: finalReviewError,
        tokens: tokenSummary(usage, resolved),
      },
    });
    const r = await this.bus.waitForResponse(approvalId, ctx.signal).catch(() => {
      throw new CancelledError();
    });
    if (r.type === "approval.granted") {
      this.bus.emit({ type: "approval.granted", actor: "user", run: ctx.run.runId, data: { approvalId, kind: "result", choice: r.choice ?? "approve" } });
      return { choice: r.choice ?? "approve" };
    }
    const feedback = r.type === "approval.denied" ? r.feedback : undefined;
    this.bus.emit({ type: "approval.denied", actor: "user", run: ctx.run.runId, data: { approvalId, kind: "result", feedback } });
    return { choice: "reject", feedback };
  }

  private async promote(ctx: RunContext): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
    const vcs = this.project.vcs;
    const res = await vcs.promote(ctx.run);
    if (res.status === "promoted") {
      this.bus.emit({ type: "run.promoted", run: ctx.run.runId, data: { target: ctx.run.targetBranch, sha: res.sha } });
      return { ok: true, sha: res.sha };
    }
    if (res.conflict || !res.rebased) {
      const c = await askUser(ctx, undefined, "promote_conflict", `Your branch ${ctx.run.targetBranch} moved during the run and the run's commits conflict with it: ${(res.conflict ?? []).join(", ")}. The run's work stays on its integration ref.`, ["rollback"]);
      void c;
      return { ok: false, error: "target branch moved; conflicts" };
    }
    // Moved base at final approval: re-run presets, quick cross-family review if files overlap.
    const checks = [...new Set([...ctx.merged.values()].flatMap((m) => m.task.checks ?? []))];
    const rebased = res.rebased;
    const verdict = await this.withThrowaway(ctx, rebased, "promote-verify", async (env) => {
      const out = await runChecks(ctx, checks, env.dir);
      if (out.some((c) => c.exit_code !== 0)) return `checks failed on the rebased result: ${out.filter((c) => c.exit_code !== 0).map((c) => c.preset).join(", ")}`;
      if (res.overlap.length) {
        const diff = await vcs.diff(res.targetSha, rebased);
        const rv = await this.invoker.invoke({
          role: "reviewer",
          schema: "task_review",
          prompt: `The run's approved result was rebased onto ${ctx.run.targetBranch}, which moved. Files touched by both: ${res.overlap.join(", ")}.\n<diff>\n${diff.slice(0, 80000)}\n</diff>\nCheck only that the rebase kept the change correct.`,
          cwd: env.dir,
          addDirs: ctx.addDirs,
          envKind: "throwaway",
          resolve: { authors: [this.majorityFamily(ctx)] },
          ids: ids(ctx),
          signal: ctx.signal,
        });
        if (!rv.ok || rv.value.verdict !== "accept") return `review of the rebased result rejected it${rv.ok ? ": " + rv.value.summary : ""}`;
      }
      return undefined;
    });
    if (verdict) {
      const c = await askUser(ctx, undefined, "promote_moved", `${verdict}. Promote anyway is not offered; the run will be rolled back (its refs are kept).`, ["rollback"]);
      void c;
      return { ok: false, error: verdict };
    }
    const done = await vcs.promoteRebased(ctx.run, rebased);
    this.bus.emit({ type: "run.promoted", run: ctx.run.runId, data: { target: ctx.run.targetBranch, sha: done.sha, rebased: true } });
    return { ok: true, sha: done.sha };
  }

  private async rollback(ctx: RunContext, reason: string, feedback?: string): Promise<void> {
    if (ctx.run.mainSwitched) await this.project.editor.perform("revert_unsaved", { run: ctx.run.runId, signal: undefined });
    const wasSwitched = ctx.run.mainSwitched;
    await this.project.vcs.rollbackRun(ctx.run);
    if (wasSwitched) await this.project.editor.perform(this.project.vcs.capabilities().editorRestartOnSwitch ? "restart" : "reload", { run: ctx.run.runId });
    this.journals.recordRun(this.bus, ctx.run.runId, "rejected", ctx, feedback);
    if (ctx.merged.size > 0) {
      this.bus.emit({ type: "studio.message", run: ctx.run.runId, data: { persona: "Hermes", text: `Run rolled back (${reason}); ${ctx.merged.size} completed task(s) are still saved on ${ctx.run.integrationRef}.`, raw: "run.rolled_back" } });
    }
    this.bus.emit({ type: "run.rolled_back", run: ctx.run.runId, data: { reason, feedback, target: ctx.run.targetBranch } });
    this.bus.emit({ type: "run.finished", run: ctx.run.runId, data: { status: "rolled_back", reason } });
  }
}

function failedIds(outcomes: Map<string, TaskOutcome>): string[] {
  return [...outcomes].filter(([, o]) => o.status !== "merged").map(([id]) => id);
}

export function tokenSummary(usage: HarnessEvent[], resolved: Record<string, string>): TokenSummary {
  const s: TokenSummary = { total: 0, byRole: {}, byModel: {}, wasted: 0, cacheReadRatio: 0 };
  let input = 0;
  let cacheRead = 0;
  for (const e of usage) {
    const d = e.data as Record<string, number | string>;
    const n = Number(d.input_tokens ?? 0) + Number(d.output_tokens ?? 0);
    s.total += n;
    s.byRole[String(d.role)] = (s.byRole[String(d.role)] ?? 0) + n;
    s.byModel[String(d.model)] = (s.byModel[String(d.model)] ?? 0) + n;
    input += Number(d.input_tokens ?? 0) + Number(d.cache_read_tokens ?? 0);
    cacheRead += Number(d.cache_read_tokens ?? 0);
    const outcome = resolved[`${e.task}#${e.attempt}`];
    if (outcome && outcome !== "accepted") s.wasted += n;
  }
  s.cacheReadRatio = input ? cacheRead / input : 0;
  return s;
}
