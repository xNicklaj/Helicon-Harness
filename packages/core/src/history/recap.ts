import type { HarnessEvent } from "../events/types.js";
import { tokenSummary } from "../orchestrator/orchestrator.js";

/** Each moment of the run counted once; the four parts add up to the total. */
export interface RecapSplit {
  models: number;
  tests: number;
  you: number;
  other: number;
}

export interface RecapStage {
  label: string;
  task?: string;
  ms?: number;
  /** Rejected attempts (task rows only). */
  rejected?: number;
  /** The stage's own time in the same four parts; unknown when any interval of the run is. */
  split?: RecapSplit;
}

export interface RecapModel {
  persona?: string;
  model?: string;
  /** Every role this model played, in order of first appearance. */
  roles: string[];
  runs: number;
  /** CLI time minus the presets this model ran itself. */
  ms?: number;
  tokens: number;
}

export interface RecapStep {
  /** Epoch ms the step started (falls back to the event time). */
  at?: number;
  label: string;
  /** "persona/role", "harness" or "you". */
  who: string;
  /** Undefined for instant events or an unknown interval. */
  ms?: number;
}

/** Numbers for the run recap card. `undefined` means "unknown". All times in ms. */
export interface RunRecap {
  runId: string;
  tasks: number;
  modelRuns: number;
  tokens: number;
  totalMs?: number;
  activeMs?: number;
  split?: RecapSplit;
  stages: RecapStage[];
  models: RecapModel[];
  costs: {
    tests?: { runs: number; ms?: number };
    rejected: { task: string; attempts: number; ms?: number }[];
  };
  timeline: RecapStep[];
}

type Iv = { start?: number; end?: number };
type Data = Record<string, unknown>;
type Cli = { e: HarnessEvent; iv: Iv };
type Preset = { e: HarnessEvent; iv: Iv };

const time = (s: unknown): number | undefined => {
  const n = typeof s === "string" ? Date.parse(s) : NaN;
  return Number.isNaN(n) ? undefined : n;
};
const len = (iv: Iv) => (iv.start === undefined || iv.end === undefined ? undefined : iv.end - iv.start);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const data = (e: HarnessEvent) => (e.data ?? {}) as Data;
const cliKey = (e: HarnessEvent) => `${e.task ?? ""}|${e.attempt ?? ""}|${String(data(e).role ?? "")}`;
const who = (persona: unknown, role: unknown) => [str(persona), str(role)].filter(Boolean).join("/") || "harness";
const sum = (xs: (number | undefined)[]) => (xs.some((x) => x === undefined) ? undefined : xs.reduce<number>((a, b) => a + b!, 0));

/** Pure: turns a run's history entries into the recap card numbers. No I/O, no model calls. */
export function buildRecap(entries: Iterable<HarnessEvent>, runId: string): RunRecap {
  const log = [...entries].filter((e) => e.run === runId);
  let runStart: number | undefined;
  let runEnd: number | undefined;
  let planned: number | undefined;
  const presets: Preset[] = [];
  const clis: Cli[] = [];
  const waits: { e: HarnessEvent; iv: Iv }[] = [];
  const openCli = new Map<string, Cli[]>();
  const openWait = new Map<string, Iv>();
  let orphanExit = false;
  const tasks = new Map<string, { iv: Iv; rejected: number }>();
  const attemptStart = new Map<string, number | undefined>();
  const rejected = new Map<string, (number | undefined)[]>();
  // Final review rounds: shortcut: a failed round closes when the next round's checks or a follow-up task start; revisit if final review gains a round id.
  const rounds: Iv[] = [];
  let round: (Iv & { exit?: number }) | undefined;
  let roundBroken = false;
  const closeRound = (end: number | undefined) => {
    if (!round) return;
    rounds.push({ start: roundBroken ? undefined : round.start, end });
    round = undefined;
    roundBroken = false;
  };
  const openRound = (start: number | undefined) => {
    if (round?.exit !== undefined) closeRound(round.exit);
    round ??= { start };
    if (start === undefined) roundBroken = true;
    else if (round.start === undefined || start < round.start) round.start = start;
  };
  const steps: (RecapStep & { i: number })[] = [];
  const step = (at: number | undefined, label: string, by: string, ms?: number) => steps.push({ at, label, who: by, ms, i: steps.length });

  for (const e of log) {
    const t = time(e.ts);
    const d = data(e);
    const aid = str(d.approvalId);
    if (aid && e.type !== "approval.requested") {
      const w = openWait.get(aid);
      if (w) {
        w.end = t;
        openWait.delete(aid);
      }
    }
    const on = e.task ? ` · ${e.task}` : "";
    switch (e.type) {
      case "run.started":
        runStart ??= t;
        break;
      case "run.finished":
        runEnd = t;
        break;
      case "plan.approved":
        planned = t;
        break;
      case "task.started":
        if (e.task && !tasks.has(e.task)) tasks.set(e.task, { iv: { start: t }, rejected: 0 });
        if (round?.exit !== undefined) closeRound(round.exit);
        break;
      case "task.finished": {
        const k = e.task && tasks.get(e.task);
        if (k) k.iv.end = t;
        break;
      }
      case "attempt.started":
        attemptStart.set(`${e.task}#${e.attempt}`, t);
        break;
      case "attempt.resolved": {
        step(t, `Attempt ${e.attempt ?? "?"} ${String(d.outcome ?? "resolved")}${on}`, "harness");
        if (d.outcome !== "rejected" || !e.task) break;
        const k = tasks.get(e.task);
        if (k) k.rejected++;
        const s = attemptStart.get(`${e.task}#${e.attempt}`);
        rejected.set(e.task, [...(rejected.get(e.task) ?? []), s === undefined || t === undefined ? undefined : t - s]);
        break;
      }
      case "preset.ran": {
        const s = time(d.started_at);
        const dur = typeof d.duration_ms === "number" ? d.duration_ms : undefined;
        const iv = { start: s, end: s !== undefined && dur !== undefined ? s + dur : undefined };
        presets.push({ e, iv });
        const mine = d.source === "harness-mcp";
        const by = mine ? who(lastPersona(clis, e), d.role) : "harness";
        step(s ?? t, `Preset ${String(d.preset ?? "?")}${on}`, by, dur);
        if (!e.task && !mine) openRound(s);
        break;
      }
      case "cli.spawned": {
        const c = { e, iv: { start: t } };
        clis.push(c);
        const k = cliKey(e);
        openCli.set(k, [...(openCli.get(k) ?? []), c]);
        if (d.role === "final_reviewer") openRound(t);
        break;
      }
      case "cli.exited": {
        const c = openCli.get(cliKey(e))?.shift();
        if (c) c.iv.end = t;
        else orphanExit = true;
        if (d.role === "final_reviewer" && round) round.exit = t;
        break;
      }
      case "final_review.completed":
        step(t, `Final review ${String(d.verdict ?? "completed")}`, who(d.persona, "final_reviewer"));
        if (round) closeRound(t);
        break;
      case "review.verdict":
        step(t, `Review ${String(d.verdict ?? "")}${on}`, who(d.persona, "reviewer"));
        break;
      case "approval.requested":
        if (aid) {
          const iv: Iv = { start: t };
          waits.push({ e, iv });
          openWait.set(aid, iv);
        }
        break;
    }
  }
  if (round) closeRound(round.exit);

  for (const c of clis) {
    const d = data(c.e);
    step(c.iv.start, `${String(d.role ?? "model")} run${c.e.task ? ` · ${c.e.task}` : ""}`, who(d.persona, d.role), len(c.iv));
  }
  for (const w of waits) step(w.iv.start, `Waiting for you: ${String(data(w.e).kind ?? "approval")}`, "you", len(w.iv));

  const totalMs = runStart !== undefined && runEnd !== undefined ? runEnd - runStart : undefined;
  const testIvs = presets.map((p) => p.iv);
  const cliIvs = clis.map((c) => c.iv);
  const waitIvs = waits.map((w) => w.iv);
  const complete = !orphanExit && [...testIvs, ...cliIvs, ...waitIvs].every((iv) => len(iv) !== undefined);
  const split = totalMs !== undefined && complete ? splitTime(runStart!, runEnd!, testIvs, cliIvs, waitIvs) : undefined;

  // Models: one row per persona and model, whatever roles it played.
  const groups = new Map<string, RecapModel & { parts: (number | undefined)[] }>();
  const group = (d: Data) => {
    const k = `${d.persona ?? ""}|${d.model ?? ""}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { persona: str(d.persona), model: str(d.model), roles: [], runs: 0, tokens: 0, parts: [] }));
    const role = str(d.role);
    if (role && !g.roles.includes(role)) g.roles.push(role);
    return g;
  };
  for (const c of clis) {
    const g = group(data(c.e));
    g.runs++;
    const own = presets.filter((p) => data(p.e).source === "harness-mcp" && cliKey(p.e) === cliKey(c.e));
    const l = len(c.iv);
    g.parts.push(l === undefined || own.some((p) => len(p.iv) === undefined) ? undefined : l - covered(c.iv.start!, c.iv.end!, own.map((p) => p.iv)));
  }
  const usage = log.filter((e) => e.type === "usage.recorded");
  for (const u of usage) {
    const d = data(u);
    group(d).tokens += Number(d.input_tokens ?? 0) + Number(d.output_tokens ?? 0);
  }
  const models = [...groups.values()]
    .map(({ parts, ...m }) => ({ ...m, ms: sum(parts) }))
    .sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1));

  /** Splits one window of the run, counting only that task's work (no task: planning and final review). */
  const within = (iv: Iv, task?: string): RecapSplit | undefined => {
    if (!complete || len(iv) === undefined) return undefined;
    const of = (l: { e: HarnessEvent; iv: Iv }[]) => l.filter((x) => x.e.task === task).map((x) => x.iv);
    return splitTime(iv.start!, iv.end!, of(presets), of(clis), of(waits));
  };
  const planning = { start: runStart, end: planned };
  const stages: RecapStage[] = [{ label: "Planning", ms: len(planning), split: within(planning) }];
  for (const [id, k] of tasks) stages.push({ label: id, task: id, ms: len(k.iv), rejected: k.rejected, split: within(k.iv, id) });
  if (rounds.length) {
    const parts = rounds.map((r) => within(r));
    const add = (k: keyof RecapSplit) => parts.reduce((a, p) => a + p![k], 0);
    const split = parts.every(Boolean) ? { models: add("models"), tests: add("tests"), you: add("you"), other: add("other") } : undefined;
    stages.push({ label: "Final review", ms: sum(rounds.map(len)), split });
  }

  const activeMs = totalMs !== undefined && split ? totalMs - split.you : undefined;
  return {
    runId,
    tasks: tasks.size,
    modelRuns: clis.length,
    tokens: tokenSummary(usage, {}).total,
    totalMs,
    activeMs,
    split,
    stages,
    models,
    costs: {
      ...(presets.length ? { tests: { runs: presets.length, ms: sum(presets.map((p) => (typeof data(p.e).duration_ms === "number" ? (data(p.e).duration_ms as number) : undefined))) } } : {}),
      rejected: [...rejected].map(([task, parts]) => ({ task, attempts: parts.length, ms: sum(parts) })),
    },
    timeline: steps.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.i - b.i).map(({ i: _i, ...s }) => s),
  };
}

function lastPersona(clis: Cli[], e: HarnessEvent): unknown {
  for (let i = clis.length - 1; i >= 0; i--) if (cliKey(clis[i]!.e) === cliKey(e)) return data(clis[i]!.e).persona;
  return undefined;
}

/** Length of [a, b] covered by the union of `ivs` (all complete). */
function covered(a: number, b: number, ivs: Iv[]): number {
  const parts = ivs.map((iv) => [Math.max(a, iv.start!), Math.min(b, iv.end!)] as const).filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [s, e] of parts) {
    if (e <= end) continue;
    total += e - Math.max(s, end);
    end = e;
  }
  return total;
}

function splitTime(start: number, end: number, tests: Iv[], models: Iv[], you: Iv[]): RecapSplit {
  const out: RecapSplit = { models: 0, tests: 0, you: 0, other: 0 };
  const pts = new Set([start, end]);
  for (const iv of [...tests, ...models, ...you]) for (const p of [iv.start!, iv.end!]) if (p > start && p < end) pts.add(p);
  const sorted = [...pts].sort((a, b) => a - b);
  const open = (l: Iv[], m: number) => l.some((iv) => iv.start! < m && m < iv.end!);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const m = (a + b) / 2;
    out[open(tests, m) ? "tests" : open(models, m) ? "models" : open(you, m) ? "you" : "other"] += b - a;
  }
  return out;
}
