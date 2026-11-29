import { describe, expect, it } from "vitest";
import { createHarness } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

const COMMANDS = `tests:\n  run: node -e "process.exit(require('fs').readFileSync('feature.txt','utf8').trim()==='good'?0:1)"\n`;
const task = { id: "t1", goal: "Do t1", kind: "code", depends_on: [], files_in_scope: ["feature.txt"], acceptance_criteria: ["tests pass"], checks: ["tests"] };
const accept = { verdict: "accept", findings: [], summary: "ok" };
const lessons = (prompt: string) => /<lessons_from_past_runs>([\s\S]*?)<\/lessons_from_past_runs>/.exec(prompt)?.[1] ?? "";

describe("studio lessons", () => {
  it("feeds a rejected run's feedback into the next run's planner (all rounds) and worker prompts", async () => {
    const repo = makeRepo({ "README.md": "# demo\n", ".harness/commands.yaml": COMMANDS });
    // Per-role lists are consumed across both runs; run 2 asks a question and gets a plan-review blocker.
    const f = fakeClis({
      router: [{ complexity: "normal", planning_tier: "frontier", rationale: "multi-step" }],
      scanner: [{ engine: "none", summary: "Tiny repo." }],
      planner: [
        { questions: [], tasks: [task] },
        { questions: [{ id: "q1", question: "Which file?", options: ["feature.txt"] }], tasks: [] },
        { questions: [], tasks: [task] },
        { questions: [], tasks: [task] },
      ],
      plan_reviewer: [
        { findings: [], summary: "ok" },
        { findings: [{ severity: "blocker", tasks: ["t1"], rationale: "Needs more criteria." }], summary: "No." },
        { findings: [], summary: "ok" },
      ],
      worker: [{ structured: { task_id: "$TASK", status: "done", summary: "Wrote it", files_changed: ["feature.txt"], commands_run: [] }, writes: { "feature.txt": "good" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const h = createHarness({ projectRoot: repo, home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
    let results = 0;
    h.bus.subscribe((e) => {
      if (e.type !== "approval.requested") return;
      const approvalId = String(e.data.approvalId);
      setImmediate(() => {
        if (e.data.kind === "questions") h.bus.respond({ type: "answer.given", approvalId, answers: { q1: "feature.txt" } });
        else if (e.data.kind === "result" && results++ === 0) h.bus.respond({ type: "approval.denied", approvalId, feedback: "Never touch the README" });
        else h.bus.respond({ type: "approval.granted", approvalId, choice: e.data.kind === "result" ? "approve" : undefined });
      });
    });

    expect((await h.orchestrator.run({ prompt: "Add the feature" })).status).toBe("rolled_back");
    const before = f.calls().length;
    expect((await h.orchestrator.run({ prompt: "Add the feature" })).status).toBe("promoted");

    const calls = f.calls();
    expect(lessons(calls.slice(0, before).find((c) => c.role === "planner")!.prompt)).not.toContain("Never touch the README");
    const planners = calls.slice(before).filter((c) => c.role === "planner");
    expect(planners).toHaveLength(3); // first plan, re-plan after questions, revision after review
    for (const p of planners) expect(lessons(p.prompt)).toContain("Never touch the README");
    const worker = calls.slice(before).find((c) => c.role === "worker")!;
    expect(lessons(worker.prompt)).toContain("Never touch the README");
    h.close();
  });
});
