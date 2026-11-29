import { describe, expect, it } from "vitest";
import { createHarness, type HarnessEvent } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

const task = { id: "t1", goal: "Do t1", kind: "code", depends_on: [], files_in_scope: ["feature.txt"], acceptance_criteria: ["done"], checks: ["lint"] };
const accept = { verdict: "accept", findings: [], summary: "ok" };

describe("attachments", () => {
  it("reach the planner and worker prompts; run.started keeps them apart from the prompt", async () => {
    const repo = makeRepo({ "README.md": "# demo\n", ".harness/commands.yaml": `lint:\n  run: 'node -e ""'\n` });
    const f = fakeClis({
      router: [{ complexity: "normal", planning_tier: "frontier", rationale: "x" }],
      scanner: [{ engine: "none", summary: "Tiny repo." }],
      planner: [{ questions: [], tasks: [task] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [{ structured: { task_id: "$TASK", status: "done", summary: "w", files_changed: ["feature.txt"], commands_run: [] }, writes: { "feature.txt": "good" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const h = createHarness({ projectRoot: repo, home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
    const events: HarnessEvent[] = [];
    h.bus.subscribe((e) => {
      events.push(e);
      if (e.type === "approval.requested") setImmediate(() => h.bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId), choice: e.data.kind === "result" ? "approve" : undefined }));
    });
    const s = await h.orchestrator.run({ prompt: "Add the feature", attachments: ["a.png", "docs/spec.md"] });
    expect(s.status).toBe("promoted");
    for (const role of ["planner", "worker", "reviewer"]) {
      const p = f.calls().find((c) => c.role === role)!.prompt;
      expect(p).toContain("Attached files (read them as context):");
      expect(p).toContain("- a.png");
      expect(p).toContain("- docs/spec.md");
    }
    expect(f.calls().find((c) => c.role === "reviewer")!.prompt).toMatch(/<original_request>[\s\S]*- a\.png[\s\S]*<\/original_request>/);
    expect(events.find((e) => e.type === "run.started")!.data).toMatchObject({ prompt: "Add the feature", attachments: ["a.png", "docs/spec.md"] });
    h.close();
  });
});
