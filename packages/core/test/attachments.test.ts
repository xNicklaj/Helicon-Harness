import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHarness, type HarnessEvent } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

const task = { id: "t1", goal: "Do t1", kind: "code", depends_on: [], files_in_scope: ["feature.txt"], acceptance_criteria: ["done"], checks: ["lint"] };
const accept = { verdict: "accept", findings: [], summary: "ok" };

async function runWith(attachments: string[] | undefined) {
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
  const s = await h.orchestrator.run({ prompt: "Add the feature", attachments });
  const calls = f.calls();
  h.close();
  return { s, events, calls, repo };
}

const hasDir = (c: { argv: string[] }) => c.argv.some((a) => /attachments$/.test(a));
const fileTools = ["planner", "plan_reviewer", "worker", "reviewer", "final_reviewer"];

describe("attachments", () => {
  it("text + binary attachments outside the project root are readable by every request-aware role", async () => {
    const base = tmp();
    const paths = [join(base, "spec.md"), join(base, "pic.bin")];
    writeFileSync(paths[0]!, "SPEC-CONTENT-123\n");
    writeFileSync(paths[1]!, Buffer.from([0, 1, 2, 3]));
    const { s, events, calls } = await runWith(paths);
    expect(s.status).toBe("promoted");
    for (const role of ["router", "planner", "worker", "reviewer"]) {
      const p = calls.find((c) => c.role === role)!.prompt;
      expect(p).toContain("SPEC-CONTENT-123");
      expect(p).toMatch(new RegExp(`${paths[1]!.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} -> .*attachments[\\\\/]pic\\.bin`));
    }
    // scanner is cached per commit SHA, so it stays request-agnostic and never receives per-run attachments
    const scannerCall = calls.find((c) => c.role === "scanner")!;
    expect(scannerCall.prompt).not.toContain("SPEC-CONTENT-123");
    expect(hasDir(scannerCall)).toBe(false);
    for (const c of calls) {
      if (fileTools.includes(c.role)) expect(hasDir(c), c.role).toBe(true);
      else if (c.role === "router" || c.role === "scanner" || c.role === "summarizer") expect(hasDir(c), c.role).toBe(false);
    }
    expect(calls.find((c) => c.role === "reviewer")!.prompt).toMatch(/<original_request>[\s\S]*SPEC-CONTENT-123[\s\S]*<\/original_request>/);
    expect(events.find((e) => e.type === "run.started")!.data).toMatchObject({ prompt: "Add the feature", attachments: paths });
  });

  it("a nonexistent attachment warns, is marked unreadable, and adds no add-dir", async () => {
    const { s, events, calls } = await runWith(["nope/missing.txt"]);
    expect(s.status).toBe("promoted");
    expect(events.some((e) => e.type === "warning" && String(e.data.message).includes("nope/missing.txt"))).toBe(true);
    expect(calls.find((c) => c.role === "planner")!.prompt).toMatch(/nope\/missing\.txt \(unreadable/);
    expect(calls.some(hasDir)).toBe(false);
    expect(events.find((e) => e.type === "run.started")!.data).toMatchObject({ prompt: "Add the feature", attachments: ["nope/missing.txt"] });
  });

  it("no attachments: nothing staged, no add-dir", async () => {
    const { s, calls } = await runWith(undefined);
    expect(s.status).toBe("promoted");
    expect(calls.some(hasDir)).toBe(false);
  });
});
