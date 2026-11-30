import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askUser } from "../src/orchestrator/task-loop.js";
import { git } from "./helpers.js";
import { accept, done, route, scan, setup, task } from "./e2e-helpers.js";

describe("end to end (fake CLIs)", () => {
  it("plans, reviews cross-family, merges into the integration ref and promotes on approval", async () => {
    const { repo, f, h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1"), task("t2", ["t1"], { files_in_scope: ["second.txt"], checks: ["lint"] })] }],
      plan_reviewer: [{ findings: [], summary: "Good plan." }],
      worker: [{ structured: done(), writes: { "feature.txt": "good" } }, { structured: done("Wrote second.txt"), writes: { "second.txt": "two" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const base = git(repo, "rev-parse", "main");
    const s = await h.orchestrator.run({ prompt: "Add the feature", mcpServers: ["picked"] });
    if (s.status !== "promoted") console.log("DEBUG", s.error, JSON.stringify(events.filter((e) => e.type === "error" || e.type === "warning").map((e) => e.data)).slice(0, 3000));
    expect(s.status).toBe("promoted");
    expect(s.merged.sort()).toEqual(["t1", "t2"]);
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("good");
    expect(git(repo, "rev-list", "--count", `${base}..main`)).toBe("2");
    const msg = git(repo, "log", "-1", "--format=%B", "main~1");
    expect(msg).toContain("Harness-Run: " + s.runId);
    expect(msg).toContain("Harness-Task: t1");
    expect(msg).toMatch(/Harness-Models: sonnet@claude \(author\), gemini-4-carbon@agy \(review\)/);

    const calls = f.calls();
    const byRole = Object.fromEntries(calls.map((c) => [c.role, `${c.model}@${c.cli}`]));
    expect(byRole).toMatchObject({
      router: "haiku@claude",
      scanner: "gemini-4-hydrogen@agy",
      planner: "opus@claude",
      plan_reviewer: "gemini-4-carbon@agy",
      worker: "sonnet@claude",
      reviewer: "gemini-4-carbon@agy",
      final_reviewer: "gemini-4-carbon@agy",
    });
    const planReview = calls.find((c) => c.role === "plan_reviewer")!;
    expect(planReview.argv[planReview.argv.indexOf("--effort") + 1]).toBe("high");
    // read-only agy roles never skip permissions, and are denied commands and file writes
    const gemini = calls.filter((c) => c.cli === "agy");
    expect(gemini.length).toBeGreaterThan(0);
    for (const c of gemini) {
      expect(c.argv).not.toContain("--dangerously-skip-permissions");
      expect(JSON.parse(c.argv[c.argv.indexOf("--settings") + 1]!)).toEqual({ permissions: { deny: ["command(*)", "write_file(*)"], allow: c.role === "reviewer" || c.role === "final_reviewer" ? expect.any(Array) : ["mcp(picked/*)"] } });
    }
    // workers run in worktrees, never in the main checkout
    for (const c of calls.filter((c) => c.role === "worker")) expect(c.cwd).not.toBe(repo);
    // workers get harness-mcp (including delete_file) and never Bash
    const w = calls.find((c) => c.role === "worker")!;
    expect(w.argv[w.argv.indexOf("--disallowedTools") + 1]).toContain("Bash");
    expect(w.argv[w.argv.indexOf("--allowedTools") + 1]!.split(",")).toContain("mcp__harness__delete_file");
    // Claude roles with tools can invoke skills; tool-less roles stay tool-less
    for (const flag of ["--tools", "--allowedTools"]) expect(w.argv[w.argv.indexOf(flag) + 1]!.split(",")).toContain("Skill");
    const router = calls.find((c) => c.role === "router")!;
    expect(router.argv[router.argv.indexOf("--tools") + 1]).toBe("");
    // only the selected server is approved; other user servers are denied, this run's own are left to their rules
    const [allow, block] = JSON.parse(w.argv[w.argv.indexOf("--settings") + 1]!).hooks.PreToolUse;
    expect("mcp__picked__x").toMatch(new RegExp(allow.matcher));
    expect("mcp__other__x").not.toMatch(new RegExp(allow.matcher));
    expect("mcp__other__x").toMatch(new RegExp(block.matcher));
    for (const own of ["mcp__picked__x", "mcp__harness__run_preset"]) expect(own).not.toMatch(new RegExp(block.matcher));
    expect(w.argv).not.toContain("--strict-mcp-config");
    expect(router.argv).not.toContain("--settings");
    expect(router.argv).toContain("--strict-mcp-config");
    const mcp = JSON.parse(w.argv[w.argv.indexOf("--mcp-config") + 1]!);
    expect(Object.keys(mcp.mcpServers)).toEqual(["harness"]);

    const types = events.map((e) => e.type);
    for (const t of ["run.started", "route.decided", "scan.completed", "plan.proposed", "plan.reviewed", "plan.approved", "attempt.resolved", "review.verdict", "final_review.completed", "run.promoted", "run.finished"]) expect(types).toContain(t);
    expect(h.recorder.log.verify().ok).toBe(true);
    const ran = events.filter((e) => e.type === "preset.ran");
    expect(ran.length).toBeGreaterThan(0);
    for (const e of ran) expect(Date.parse(String(e.data.started_at))).not.toBeNaN();
    const asks = events.filter((e) => e.type === "approval.requested");
    expect(asks.length).toBeGreaterThan(0);
    for (const a of asks) {
      const i = events.indexOf(a);
      expect(events.slice(i + 1).some((e) => e.data?.approvalId === a.data.approvalId)).toBe(true);
    }
    expect(s.tokens.total).toBeGreaterThan(0);
    expect(h.recorder.index!.tokensBy("role").length).toBeGreaterThan(3);
    // the worktrees are gone
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    h.close();
  });

  it("gives agy a shell only to a role granted one; a worker without it may still write", async () => {
    const { f, h } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [{ questions: [], tasks: [task("t1", [], { worker: "gemini" })] }],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
        reviewer: [accept],
        final_reviewer: [accept],
      },
      { ".harness/roles/plan_reviewer.yaml": "name: plan_reviewer\nbash: true\n" },
    );
    expect((await h.orchestrator.run({ prompt: "Add the feature" })).status).toBe("promoted");
    const argv = (role: string) => f.calls().find((c) => c.role === role)!.argv;
    expect(argv("plan_reviewer")).toContain("--dangerously-skip-permissions");
    const settings = (role: string) => JSON.parse(argv(role)[argv(role).indexOf("--settings") + 1]!);
    expect(argv("plan_reviewer")).not.toContain("--settings"); // nothing to deny, and no MCP server selected
    expect(argv("worker")).not.toContain("--dangerously-skip-permissions");
    expect(settings("worker")).toEqual({ permissions: { deny: ["command(*)"], allow: ["write_file(*)", "mcp(helicon-worker_harness/*)"] } });
    h.close();
  });

  it("runs the tests preset when checks is omitted, and runs none when checks is explicitly []", async () => {
    const { h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1", [], { checks: undefined })] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [{ structured: done(), writes: { "feature.txt": "bad" } }, { structured: done(), writes: { "feature.txt": "good" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    // the failing preset rejects the first attempt even though the reviewer accepted it
    expect(events.filter((e) => e.type === "attempt.resolved").map((e) => e.data.outcome)).toEqual(["rejected", "accepted"]);
    expect(events.some((e) => e.type === "preset.ran" && e.data.preset === "tests")).toBe(true);
    h.close();

    // Explicit checks: [] (e.g. docs-only task) runs no check presets at all.
    const docs = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("docs-1", [], { files_in_scope: ["docs/report.md"], checks: [] })] }],
      plan_reviewer: [{ findings: [], summary: "ok" }],
      worker: [{ structured: done("Wrote report"), writes: { "docs/report.md": "# Report\n" } }],
      reviewer: [accept],
      final_reviewer: [accept],
    });
    const s2 = await docs.h.orchestrator.run({ prompt: "Write a report" });
    expect(s2.status).toBe("promoted");
    expect(docs.events.filter((e) => e.type === "preset.ran")).toHaveLength(0);
    docs.h.close();
  });

  it("notices when an alias starts serving a new model (the persona stays)", async () => {
    const { h, events } = setup({ router: [route], scanner: [scan], planner: [{ questions: [], tasks: [] }], plan_reviewer: [{ findings: [], summary: "ok" }] });
    // first run records what each alias served; fake init reports the alias itself
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(h.project.stateDir, "served-models.json"), JSON.stringify({ "haiku@claude": "claude-haiku-4" }));
    await h.orchestrator.run({ prompt: "nothing" });
    const changed = events.find((e) => e.type === "model.changed");
    expect(changed?.data).toMatchObject({ persona: "Thalia", from: "claude-haiku-4", to: "haiku" });
    h.close();
  });

  it("records the answer to an askUser question with its approvalId", async () => {
    const { h, events } = setup({}, {}, { k: (e, h) => void h.bus.respond({ type: "approval.denied", approvalId: String(e.data.approvalId) }) });
    const ctx = { bus: h.bus, signal: undefined, run: { runId: "r1" } } as unknown as Parameters<typeof askUser>[0];
    expect(await askUser(ctx, "t1", "k", "ok?", ["skip", "abort"])).toBe("abort");
    const ask = events.find((e) => e.type === "approval.requested")!;
    const ans = events.find((e) => e.type === "approval.denied")!;
    expect(ans.data).toEqual({ approvalId: ask.data.approvalId, kind: "k", choice: "abort" });
    expect(ans.actor).toBe("user");
    h.close();
  });

  it("refuses to start on a dirty tree", async () => {
    const { repo, h } = setup({});
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(repo, "dirty.txt"), "x");
    const s = await h.orchestrator.run({ prompt: "x" });
    expect(s.status).toBe("refused");
    h.close();
  });
});
