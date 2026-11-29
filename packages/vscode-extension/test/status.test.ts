import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "@helicon/core";
import { RunStatus } from "../src/status.js";

const ev = (type: string, sec: number, data: object = {}, extra: object = {}): HarnessEvent => ({ type, ts: new Date(sec * 1000).toISOString(), actor: "harness", data: data as Record<string, unknown>, ...extra });

describe("run status", () => {
  it("follows agents, waits for the user and ends", () => {
    const s = new RunStatus();
    expect(s.current.state).toBe("idle");
    s.apply(ev("run.started", 100));
    s.apply(ev("cli.spawned", 101, { role: "final_reviewer", persona: "Castor", model: "carbon" }));
    expect(s.current).toEqual({ state: "working", text: "Final review · Castor (carbon)", since: 101000 });
    s.apply(ev("cli.exited", 150, { role: "final_reviewer" }));
    expect(s.current.text).toMatch(/^Harness working/);
    s.apply(ev("approval.requested", 151, { approvalId: "a1", kind: "result" }));
    expect(s.current).toEqual({ state: "waiting", text: "Waiting for you: approve the result", since: 151000 });
    s.respond({ type: "approval.granted", approvalId: "a1" }, 160000);
    expect(s.current.state).toBe("working");
    s.apply(ev("run.finished", 443, { status: "promoted" }));
    expect(s.current).toEqual({ state: "done", text: "Finished: merged into your branch · took 5:43" });
    s.apply(ev("run.started", 500));
    expect(s.current.state).toBe("working");
  });

  it("flags cancelling from cancel until the run finishes", () => {
    const s = new RunStatus();
    s.apply(ev("run.started", 1));
    expect(s.current.cancelling).toBeUndefined();
    s.respond({ type: "cancel" } as never);
    expect(s.current.cancelling).toBe(true);
    s.apply(ev("run.finished", 5, { status: "rolled_back" }));
    expect(s.current.cancelling).toBeFalsy();
  });

  it("shows parallel agents separately and a failed ending", () => {
    const s = new RunStatus();
    s.apply(ev("run.started", 1));
    for (const [task, at] of [["t1", 2], ["t2", 3]] as const) s.apply(ev("cli.spawned", at, { role: "worker", model: "haiku" }, { task, attempt: 1 }));
    expect(s.current.text).toBe("Building t1 · haiku; Building t2 · haiku");
    s.apply(ev("cli.exited", 4, { role: "worker" }, { task: "t1", attempt: 1 }));
    expect(s.current).toMatchObject({ text: "Building t2 · haiku", since: 3000 });
    s.apply(ev("run.finished", 5, { status: "rolled_back", reason: "cancelled" }));
    expect(s.current).toMatchObject({ state: "failed", text: "Finished: rolled back (cancelled) · took 0:04" });
  });
});
