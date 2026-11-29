import type { EventBus } from "../events/bus.js";
import type { HistoryLog } from "../history/log.js";
import { assertNoApiKeyRequirement, stripApiKeys, SubscriptionSafetyError } from "./env.js";
import { runManaged } from "./process.js";
import { looksLikeQuota, parseRetryAfter, StreamAccumulator } from "./stream.js";
import type { CliRunner, RunOutcome, RunRequest } from "./types.js";

export interface BuiltInvocation {
  cmd: string;
  args: string[];
  stdin: string;
  env?: Record<string, string>;
  /** Removes per-run generated files; called as soon as the CLI exits. */
  cleanup?: () => void;
}

export interface RunnerOptions {
  binary: string;
  /** Where to store transcripts as blobs (optional). */
  history?: HistoryLog;
  /** Abort if the CLI reports it is using an API key instead of the subscription login. */
  guardApiKeySource?: boolean;
  /** Relative tolerance for per-turn vs total usage reconciliation. */
  reconcileTolerance?: number;
  machine?: string;
}

export abstract class BaseRunner implements CliRunner {
  abstract readonly cli: "claude" | "agy";
  /** Last session totals per session id, to take a resumed run's share. */
  private sessionTotals = new Map<string, NonNullable<ReturnType<StreamAccumulator["sessionUsage"]>>>();
  constructor(
    protected bus: EventBus,
    protected opts: RunnerOptions,
  ) {}

  protected abstract build(req: RunRequest): BuiltInvocation;

  async run(req: RunRequest): Promise<RunOutcome> {
    assertNoApiKeyRequirement(req.env, `role ${req.role}`);
    const inv = this.build(req);
    assertNoApiKeyRequirement(inv.env, `${this.cli} runner`);
    const { env, removed } = stripApiKeys({ ...process.env, ...req.env, ...inv.env });
    const actor = `agent:${req.role}` as const;
    const ids = req.ids;
    this.bus.emit({
      type: "cli.spawned",
      actor: "harness",
      ...ids,
      data: {
        cli: this.cli,
        role: req.role,
        model: req.model.id,
        family: req.model.family,
        effort: req.effort,
        cwd: req.cwd,
        cmd: inv.cmd,
        args: inv.args,
        env: Object.fromEntries(Object.keys(env).map((k) => [k, ""])), // names only
        stripped_env: removed,
        resume: req.resumeSessionId,
        ...req.dims,
      },
    });

    const acc = new StreamAccumulator(this.bus, ids, { ...req.dims, cli: this.cli, model: req.model.id, family: req.model.family, effort: req.effort, role: req.role }, actor);
    acc.live({ kind: "start", role: req.role, persona: req.dims.persona, model: req.model.id, effort: req.effort });
    const guard = new AbortController();
    const onOuterAbort = () => guard.abort("cancel");
    req.signal?.addEventListener("abort", onOuterAbort, { once: true });
    if (req.signal?.aborted) guard.abort("cancel");
    let unsafe: string | undefined;

    const res = await runManaged({
      cmd: inv.cmd,
      args: inv.args,
      cwd: req.cwd,
      env,
      stdin: inv.stdin,
      wallMs: req.wallMs,
      inactivityMs: req.inactivityMs,
      graceMs: req.graceMs,
      signal: guard.signal,
      onStdoutLine: (line) => {
        acc.handleLine(line);
        if (this.opts.guardApiKeySource && acc.initEvent && !unsafe) {
          const src = acc.initEvent.apiKeySource;
          if (typeof src === "string" && src !== "none") {
            unsafe = `CLI reports apiKeySource=${src}; refusing to bill an API account`;
            guard.abort("unsafe");
          }
        }
      },
    });
    req.signal?.removeEventListener("abort", onOuterAbort);
    try {
      inv.cleanup?.();
    } catch {
      /* best effort; logged below */
    }

    const transcriptBlob = this.opts.history?.putBlob(acc.transcript.join("\n"));
    acc.flush();
    const loop = acc.resultUsage();
    let usage = loop;
    const session = acc.sessionUsage();
    if (loop && session) {
      const prior = req.resumeSessionId ? this.sessionTotals.get(req.resumeSessionId) : undefined;
      if (acc.sessionId) this.sessionTotals.set(acc.sessionId, session);
      if (!req.resumeSessionId) usage = { ...loop, ...session };
      else if (prior) {
        usage = {
          ...loop,
          input_tokens: session.input_tokens - prior.input_tokens,
          output_tokens: session.output_tokens - prior.output_tokens,
          cache_write_tokens: session.cache_write_tokens - prior.cache_write_tokens,
          cache_read_tokens: session.cache_read_tokens - prior.cache_read_tokens,
          cost_equiv: session.cost_equiv === undefined || prior.cost_equiv === undefined ? undefined : session.cost_equiv - prior.cost_equiv,
        };
      } else {
        // shortcut: resuming a session this process never ran counts the main loop only; persist totals if that happens in practice.
        usage = { ...loop, cost_equiv: undefined };
      }
    }
    const outcome: RunOutcome = {
      status: "ok",
      exitCode: res.code,
      sessionId: acc.sessionId,
      text: acc.finalText,
      structured: acc.structuredFromText(),
      usage,
      turnUsage: acc.turnUsage,
      transcriptBlob,
      durationMs: res.durationMs,
      args: inv.args,
      servedModel: typeof acc.initEvent?.model === "string" ? acc.initEvent.model : undefined,
    };

    const resultText = [acc.finalText, typeof acc.resultEvent?.result === "string" ? acc.resultEvent.result : "", res.stderr].join("\n");
    const isError = acc.resultEvent?.is_error === true;
    if (unsafe) {
      outcome.status = "unsafe";
      outcome.error = unsafe;
    } else if (res.spawnError) {
      outcome.status = "crashed";
      outcome.error = res.spawnError;
    } else if (res.killedBy === "cancel") {
      outcome.status = "cancelled";
    } else if (res.killedBy) {
      outcome.status = "timeout";
      outcome.error = `watchdog: ${res.killedBy} limit`;
    } else if ((isError || res.code !== 0) && looksLikeQuota(resultText)) {
      outcome.status = "quota";
      outcome.error = resultText.trim().slice(0, 500);
      outcome.retryAfterS = parseRetryAfter(resultText);
    } else if (outcome.structured !== undefined && !isError) {
      outcome.status = "ok";
    } else if (res.code !== 0 && !acc.resultEvent) {
      outcome.status = "crashed";
      outcome.error = res.stderr.trim().slice(-2000) || `exit ${res.code}`;
    } else if (isError && !acc.sessionId) {
      // The CLI failed before it had a session (e.g. agy: "failed to start conversation"): infrastructure, nothing to resume.
      // Not built from `resultText`: it joins finalText and the result text, which are the same string here.
      const reported = typeof acc.resultEvent?.result === "string" ? acc.resultEvent.result.trim() : "";
      outcome.status = "error";
      outcome.error = (reported || res.stderr.trim() || String(acc.resultEvent?.subtype ?? "error")).slice(0, 2000);
    } else {
      outcome.status = "no_result";
      outcome.error = isError ? String(acc.resultEvent?.subtype ?? "error") : "no structured result";
    }

    this.bus.emit({
      type: "usage.recorded",
      actor: "harness",
      ...ids,
      data: {
        ...req.dims,
        role: req.role,
        cli: this.cli,
        model: req.model.id,
        family: req.model.family,
        effort: req.effort,
        ...(usage ?? acc.turnUsage),
        source: usage ? "result" : "turn_sum",
        duration_ms: usage?.duration_ms ?? res.durationMs,
      },
    });
    // Compares like with like: main-loop turns against the main-loop total.
    if (loop) {
      const tol = this.opts.reconcileTolerance ?? 0.02;
      const a = acc.mainUsage.input_tokens + acc.mainUsage.output_tokens;
      const b = loop.input_tokens + loop.output_tokens;
      if (b > 0 && Math.abs(a - b) / b > tol) {
        this.bus.emit({ type: "usage.mismatch", actor: "harness", ...ids, data: { turn_sum: a, result_total: b, cli: this.cli, role: req.role } });
      }
    }
    acc.live({ kind: "end", status: outcome.status });
    this.bus.emit({
      type: "cli.exited",
      actor: "harness",
      ...ids,
      blobs: transcriptBlob ? [transcriptBlob] : undefined,
      data: {
        cli: this.cli,
        role: req.role,
        status: outcome.status,
        exit_code: res.code,
        signal: res.signal,
        killed_by: res.killedBy,
        duration_ms: res.durationMs,
        session_id: acc.sessionId,
        error: outcome.error,
      },
    });
    if (res.killedBy) this.bus.emit({ type: "cli.killed", actor: "harness", ...ids, data: { reason: res.killedBy, cli: this.cli } });
    return outcome;
  }
}

export { SubscriptionSafetyError };
