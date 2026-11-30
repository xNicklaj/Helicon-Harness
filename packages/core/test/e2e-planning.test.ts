import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { accept, done, route, scan, setup, task } from "./e2e-helpers.js";

describe("end to end (fake CLIs)", () => {
  it("pauses on quota and waits instead of breaking the cross-family rule", async () => {
    const { h, events, f } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1")] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
      reviewer: [{ quota: "Rate limit exceeded, resets in 1 seconds" }, accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(events.some((e) => e.type === "quota.paused" && e.data.account === "agy")).toBe(true);
    expect(events.some((e) => e.type === "quota.resumed")).toBe(true);
    expect(events.some((e) => e.type === "task.waiting" && e.data.reason === "waiting for review")).toBe(true);
    // never reviewed by claude
    expect(f.calls().filter((c) => c.role === "reviewer").every((c) => c.cli === "agy")).toBe(true);
    // quota is infrastructure, not quality: no escalation
    expect(events.filter((e) => e.type === "escalation")).toHaveLength(0);
    h.close();
  });

  it("asks clarifying questions before planning and resumes once on a missing result", async () => {
    const { h, f, events } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [
          { structured: { questions: [{ id: "q1", question: "Which file?", options: ["feature.txt", "other.txt"] }], tasks: [] } },
          { noResult: true },
          { structured: { questions: [], tasks: [task("t1")] } },
        ],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
        reviewer: [accept],
        final_reviewer: [accept],
      },
      {},
      { questions: (e, h) => h.bus.respond({ type: "answer.given", approvalId: String(e.data.approvalId), answers: { q1: "feature.txt" } }) },
    );
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    const planners = f.calls().filter((c) => c.role === "planner");
    expect(planners[1]!.prompt).toContain("answers_from_user");
    expect(planners[2]!.resume).toBeTruthy();
    expect(events.some((e) => e.type === "question.asked")).toBe(true);
    h.close();
  });

  it("revises the plan after blocker findings (max rounds) and shows unresolved ones at approval", async () => {
    const blocker = { findings: [{ severity: "blocker", tasks: ["t1"], rationale: "Missing acceptance criteria for docs." }], summary: "Needs work." };
    const { h, f, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1")] }, { questions: [], tasks: [task("t1")], declined: [{ finding: 0, reason: "Docs are out of scope." }] }],
      plan_reviewer: [blocker, blocker],
      worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(f.calls().filter((c) => c.role === "plan_reviewer")).toHaveLength(2);
    const approval = events.find((e) => e.type === "approval.requested" && e.data.kind === "plan")!;
    expect((approval.data.unresolved as unknown[]).length).toBe(1);
    expect((approval.data.declined as unknown[]).length).toBe(1);
    h.close();
  });

  it("runs independent code tasks in parallel and rebases the later one", async () => {
    const { repo, h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1", [], { files_in_scope: ["one.txt"], checks: ["lint"] }), task("t2", [], { files_in_scope: ["two.txt"], checks: ["lint"] })] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [
        { structured: done(), writes: { "one.txt": "1" }, sleepMs: 200 },
        { structured: done(), writes: { "two.txt": "2" }, sleepMs: 200 },
      ],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Two files" });
    expect(s.status).toBe("promoted");
    expect(existsSync(join(repo, "one.txt")) && existsSync(join(repo, "two.txt"))).toBe(true);
    expect(events.some((e) => e.type === "vcs.action" && e.data.action === "moved_base")).toBe(true);
    h.close();
  });
});
