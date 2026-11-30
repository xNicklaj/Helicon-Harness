import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers.js";
import { accept, done, reject, route, scan, setup, task } from "./e2e-helpers.js";

describe("end to end (fake CLIs)", () => {
  it("escalates after failed checks and a reviewer rejection, starting fresh each time", async () => {
    const { repo, f, h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1", [], { tier: "fast" })] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [
        { structured: done(), writes: { "feature.txt": "bad" } }, // checks fail
        { structured: done(), writes: { "feature.txt": "good", "junk.txt": "x" } }, // reviewer rejects
        { structured: done(), writes: { "feature.txt": "good" } },
      ],
      reviewer: [accept, reject, accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    const workers = f.calls().filter((c) => c.role === "worker");
    expect(workers.map((c) => `${c.model}`)).toEqual(["haiku", "haiku", "sonnet"]);
    expect(workers[1]!.argv[workers[1]!.argv.indexOf("--effort") + 1]).toBe("high");
    expect(workers[1]!.prompt).toContain("previous_attempts_failed");
    expect(workers[1]!.prompt).toContain("Failing output lines:\nAttempt 1, tests:\nFAIL feature.txt");
    // fresh from base: the rejected junk file never landed
    expect(existsSync(join(repo, "junk.txt"))).toBe(false);
    const outcomes = events.filter((e) => e.type === "attempt.resolved").map((e) => e.data.outcome);
    expect(outcomes).toEqual(["rejected", "rejected", "accepted"]);
    expect(events.filter((e) => e.type === "escalation")).toHaveLength(2);
    expect(s.tokens.wasted).toBeGreaterThan(0);
    h.close();
  });

  it("rolls back the whole run when the result is rejected; the user's branch never moves", async () => {
    const { repo, h, events } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [{ questions: [], tasks: [task("t1")] }],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
        reviewer: [accept],
        final_reviewer: [accept],
      },
      {},
      { result: (e, h) => h.bus.respond({ type: "approval.denied", approvalId: String(e.data.approvalId), feedback: "Not what I wanted" }) },
    );
    const base = git(repo, "rev-parse", "main");
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("rolled_back");
    expect(git(repo, "rev-parse", "main")).toBe(base);
    expect(existsSync(join(repo, "feature.txt"))).toBe(false);
    expect(events.some((e) => e.type === "run.rolled_back")).toBe(true);
    expect(events.some((e) => e.type === "studio.message" && String(e.data.text).includes("refs/harness/runs/"))).toBe(true);
    // user feedback becomes a confirmed studio lesson
    expect(h.orchestrator.journals.read("studio")[0]!.text).toContain("Not what I wanted");
    h.close();
  });

  it("short-circuits escalation when a worker reports blocked and respecs in one planner call", async () => {
    const blocked = { task_id: "$TASK", status: "blocked", summary: "Cannot satisfy impossible criterion.", files_changed: [], commands_run: [] };
    const { f, h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [
        { questions: [], tasks: [task("t1"), task("t2", ["t1"], { checks: [] })] },
        { questions: [], tasks: [task("t2-respec", [], { checks: [] })] },
      ],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [
        { structured: done(), writes: { "feature.txt": "good" } },
        { structured: blocked },
        { structured: done("Done after respec"), writes: { "second.txt": "ok" } },
      ],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Two tasks" });
    expect(s.status).toBe("promoted");
    // No escalation ladder climb on blocked: 1 attempt on t2, then straight to respec
    expect(events.filter((e) => e.type === "escalation")).toHaveLength(0);
    expect(f.calls().filter((c) => c.role === "worker")).toHaveLength(3);
    // Initial plan + 1 respec call (no checkPlanGraph retry)
    expect(f.calls().filter((c) => c.role === "planner")).toHaveLength(2);
    expect(f.calls().filter((c) => c.role === "planner")[1]!.prompt).toContain("depends_on: []");
    h.close();
  });

  it("runs engine tasks in the main checkout under the lock; Claude reviews them with read-only editor tools", async () => {
    const files = {
      ".harness/project.yaml": "engine: unity\neditor:\n  cli:\n    save_all: 'node -e \"\"'\n    revert_unsaved: 'node -e \"\"'\n    reload: 'node -e \"\"'\n",
      ".harness/mcp-groups.yaml": "unity-mcp:\n  command: node\n  args: [\"-e\", \"0\"]\n",
    };
    const { repo, f, h, events } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [{ questions: [], tasks: [task("e1", [], { kind: "engine", worker: "gemini", mcp_servers: ["unity-mcp"] })] }],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "bad", "Assets/x.prefab": "p" } }, { structured: done(), writes: { "feature.txt": "good" } }],
        reviewer: [accept],
        final_reviewer: [accept],
      },
      files,
    );
    const s = await h.orchestrator.run({ prompt: "Add the feature in the editor" });
    expect(s.status).toBe("promoted");
    const workers = f.calls().filter((c) => c.role === "worker");
    expect(workers.every((c) => c.cwd === repo && c.cli === "agy")).toBe(true);
    // checkpoint restore removed the rejected attempt's new asset
    expect(existsSync(join(repo, "Assets/x.prefab"))).toBe(false);
    const rv = f.calls().find((c) => c.role === "reviewer")!;
    expect(rv.cli).toBe("claude");
    expect(rv.cwd).toBe(repo);
    const allowed = rv.argv[rv.argv.indexOf("--allowedTools") + 1]!;
    expect(allowed).toContain("mcp__unity-mcp__get_*");
    expect(allowed).not.toMatch(/mcp__unity-mcp(,|$)/);
    expect(events.filter((e) => e.type === "lock.acquired").length).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.type === "editor.hook").map((e) => e.data.action)).toEqual(expect.arrayContaining(["save_all", "revert_unsaved", "reload"]));
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(repo, "branch", "--list", "harness/*")).toBe("");
    h.close();
  });
});
