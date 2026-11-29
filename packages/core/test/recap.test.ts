import { describe, expect, it } from "vitest";
import { buildRecap, tokenSummary, type HarnessEvent } from "../src/index.js";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const S = 1000;

function ev(type: string, s: number, extra: Partial<HarnessEvent> = {}, data: Record<string, unknown> = {}): HarnessEvent {
  return { type, ts: at(s), actor: "harness", run: "r1", ...extra, data };
}
const cli = (s: number, e: number | undefined, task: string | undefined, role: string, persona = "Ada", attempt = task ? 1 : undefined): HarnessEvent[] => [
  ev("cli.spawned", s, { task, attempt }, { role, persona, model: "m1" }),
  ...(e === undefined ? [] : [ev("cli.exited", e, { task, attempt }, { role })]),
];
const preset = (s: number | undefined, dur: number, ts: number, extra: Partial<HarnessEvent> = {}, data: Record<string, unknown> = {}) =>
  ev("preset.ran", ts, extra, { preset: "tests", duration_ms: dur * S, ...(s === undefined ? {} : { started_at: at(s) }), source: "harness", ...data });
const addsUp = (r: ReturnType<typeof buildRecap>) => r.split!.models + r.split!.tests + r.split!.you + r.split!.other;

describe("buildRecap", () => {
  it("counts a preset the worker ran itself as Tests and leaves it out of the model's time", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        ev("plan.approved", 5, {}, { approvalId: "p" }),
        ev("task.started", 10, { task: "a" }),
        ...cli(10, 60, "a", "worker").slice(0, 1),
        preset(20, 30, 60, { task: "a", attempt: 1 }, { source: "harness-mcp", role: "worker" }),
        ...cli(10, 60, "a", "worker").slice(1),
        ev("task.finished", 60, { task: "a" }),
        ev("run.finished", 100),
      ],
      "r1",
    );
    expect(r.split).toEqual({ tests: 30 * S, models: 20 * S, you: 0, other: 50 * S });
    expect(r.models).toEqual([{ persona: "Ada", model: "m1", roles: ["worker"], runs: 1, ms: 20 * S, tokens: 0 }]);
    expect(r.stages[0]).toEqual({ label: "Planning", ms: 5 * S, split: { tests: 0, models: 0, you: 0, other: 5 * S } });
    expect(r.stages[1]!.split).toEqual({ tests: 30 * S, models: 20 * S, you: 0, other: 0 });
    expect(r.costs.tests).toEqual({ runs: 1, ms: 30 * S });
    expect(r.timeline.map((s) => [s.label, s.who, s.ms])).toEqual([
      ["worker run · a", "Ada/worker", 50 * S],
      ["Preset tests · a", "Ada/worker", 30 * S],
    ]);
  });

  it("parallel tasks: the split adds up to the total, task stages add up to more", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        ev("task.started", 10, { task: "a" }),
        ev("task.started", 20, { task: "b" }),
        ...cli(10, 60, "a", "worker"),
        ...cli(20, 80, "b", "worker", "Bo"),
        ev("task.finished", 60, { task: "a" }),
        ev("task.finished", 80, { task: "b" }),
        ev("run.finished", 100),
      ],
      "r1",
    );
    expect(addsUp(r)).toBe(r.totalMs);
    expect(r.split).toEqual({ tests: 0, models: 70 * S, you: 0, other: 30 * S });
    const tasks = r.stages.filter((s) => s.task);
    expect(tasks.map((s) => s.ms)).toEqual([50 * S, 60 * S]);
    expect(tasks[0]!.ms! + tasks[1]!.ms!).toBeGreaterThan(r.totalMs!);
    expect(r.models.map((m) => m.persona)).toEqual(["Bo", "Ada"]);
    expect(r.tasks).toBe(2);
    expect(r.modelRuns).toBe(2);
  });

  it("a wait overlapping a running CLI counts as Models; only idle waiting is You", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        ev("approval.requested", 10, {}, { approvalId: "q1", kind: "questions" }),
        ...cli(20, 40, undefined, "planner"),
        ev("plan.approved", 50, { actor: "user" }, { approvalId: "q1" }),
        ev("run.finished", 60),
      ],
      "r1",
    );
    expect(r.split).toEqual({ tests: 0, models: 20 * S, you: 20 * S, other: 20 * S });
    expect(r.activeMs).toBe(r.totalMs! - r.split!.you);
    expect(r.timeline.find((s) => s.who === "you")).toEqual({ at: T0 + 10 * S, label: "Waiting for you: questions", who: "you", ms: 40 * S });
  });

  it("marks a rejected attempt and measures it from attempt.started to attempt.resolved", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        ev("task.started", 5, { task: "a" }),
        ev("attempt.started", 10, { task: "a", attempt: 1 }),
        ev("attempt.resolved", 40, { task: "a", attempt: 1 }, { outcome: "rejected" }),
        ev("attempt.started", 40, { task: "a", attempt: 2 }),
        ev("attempt.resolved", 70, { task: "a", attempt: 2 }, { outcome: "accepted" }),
        ev("task.finished", 70, { task: "a" }),
        ev("run.finished", 80),
      ],
      "r1",
    );
    expect(r.stages.find((s) => s.task === "a")).toEqual({ label: "a", task: "a", ms: 65 * S, rejected: 1, split: { tests: 0, models: 0, you: 0, other: 65 * S } });
    expect(r.costs.rejected).toEqual([{ task: "a", attempts: 1, ms: 30 * S }]);
    expect(r.costs.tests).toBeUndefined();
  });

  it("sums final review rounds from the first check or reviewer spawn to the verdict", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        preset(70, 10, 80),
        ...cli(80, 90, undefined, "final_reviewer"),
        ev("final_review.completed", 95, {}, { verdict: "accept", persona: "Ada" }),
        ev("run.finished", 100),
      ],
      "r1",
    );
    expect(r.stages.at(-1)).toEqual({ label: "Final review", ms: 25 * S, split: { tests: 10 * S, models: 10 * S, you: 0, other: 5 * S } });
    expect(r.timeline.at(-1)).toMatchObject({ label: "Final review accept", who: "Ada/final_reviewer", ms: undefined });
  });

  it("missing events make only the affected numbers unknown", () => {
    const run = () =>
      buildRecap(
        [
          ev("run.started", 0),
          ev("task.started", 5, { task: "a" }),
          ...cli(10, undefined, "a", "worker"),
          preset(undefined, 4, 30, { task: "a", attempt: 1 }),
          ev("usage.recorded", 31, { task: "a", attempt: 1 }, { role: "worker", persona: "Ada", model: "m1", input_tokens: 3, output_tokens: 4 }),
        ],
        "r1",
      );
    expect(run).not.toThrow();
    const r = run();
    expect(r.totalMs).toBeUndefined();
    expect(r.activeMs).toBeUndefined();
    expect(r.split).toBeUndefined();
    expect(r.models[0]).toMatchObject({ runs: 1, ms: undefined, tokens: 7 });
    expect(r.stages.find((s) => s.task === "a")!.ms).toBeUndefined();
    expect(r.tasks).toBe(1);
    expect(r.tokens).toBe(7);
    expect(r.costs.tests).toEqual({ runs: 1, ms: 4 * S });
  });

  it("an interval with no start makes the split unknown even when the run has both ends", () => {
    const r = buildRecap([ev("run.started", 0), preset(undefined, 4, 30), ev("run.finished", 50)], "r1");
    expect(r.totalMs).toBe(50 * S);
    expect(r.split).toBeUndefined();
  });

  it("gives a model one row across its roles, and each task stage only its own work", () => {
    const r = buildRecap(
      [
        ev("run.started", 0),
        ev("task.started", 10, { task: "a" }),
        ev("task.started", 10, { task: "b" }),
        ...cli(10, 30, "a", "worker"),
        ...cli(30, 40, "b", "reviewer"),
        ev("task.finished", 40, { task: "a" }),
        ev("task.finished", 40, { task: "b" }),
        ev("run.finished", 40),
      ],
      "r1",
    );
    expect(r.models).toEqual([{ persona: "Ada", model: "m1", roles: ["worker", "reviewer"], runs: 2, ms: 30 * S, tokens: 0 }]);
    expect(r.stages.filter((s) => s.task).map((s) => s.split!.models)).toEqual([20 * S, 10 * S]);
  });

  it("counts tokens like tokenSummary and ignores other runs", () => {
    const usage = [
      ev("usage.recorded", 1, {}, { role: "worker", model: "m1", input_tokens: 100, output_tokens: 20, cache_read_tokens: 500 }),
      ev("usage.recorded", 2, {}, { role: "reviewer", model: "m2", input_tokens: 7, output_tokens: 3 }),
    ];
    const other = [
      ev("usage.recorded", 1, { run: "r2" }, { role: "worker", model: "m1", input_tokens: 999, output_tokens: 1 }),
      ev("task.started", 1, { run: "r2", task: "x" }),
      ev("cli.spawned", 1, { run: "r2" }, { role: "worker" }),
    ];
    const r = buildRecap([ev("run.started", 0), ...usage, ...other, ev("run.finished", 3)], "r1");
    expect(r.tokens).toBe(tokenSummary(usage, {}).total);
    expect(r.tokens).toBe(130);
    expect(r.tasks).toBe(0);
    expect(r.modelRuns).toBe(0);
    expect(r.models.reduce((a, m) => a + m.tokens, 0)).toBe(130);
    expect(r.split).toEqual({ tests: 0, models: 0, you: 0, other: 3 * S });
  });
});
