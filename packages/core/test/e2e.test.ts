import { describe, expect, it } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHarness, type HarnessEvent, type Harness } from "../src/index.js";
import { askUser } from "../src/orchestrator/task-loop.js";
import { fakeClis, git, makeRepo, tmp } from "./helpers.js";

const COMMANDS = `tests:\n  run: node -e "const ok=require('fs').readFileSync('feature.txt','utf8').trim()==='good';if(!ok)console.log('FAIL feature.txt');process.exit(ok?0:1)"\nlint:\n  run: 'node -e ""'\n`;

const route = { complexity: "normal", planning_tier: "frontier", rationale: "multi-step" };
const scan = { engine: "none", summary: "Tiny repo with a README." };
const task = (id: string, deps: string[] = [], extra: Record<string, unknown> = {}) => ({
  id, goal: `Do ${id}`, kind: "code", depends_on: deps, files_in_scope: ["feature.txt"], acceptance_criteria: ["tests pass"], checks: ["tests"], ...extra,
});
const accept = { verdict: "accept", findings: [], summary: "Meets the criteria." };
const reject = { verdict: "reject", findings: [{ severity: "blocker", file: "feature.txt", rationale: "Wrong content written." }], summary: "No." };
const done = (summary = "Wrote feature.txt") => ({ task_id: "$TASK", status: "done", summary, files_changed: ["feature.txt"], commands_run: [] });

function setup(scenario: Record<string, unknown>, files: Record<string, string> = {}, auto: Record<string, (e: HarnessEvent, h: Harness) => void> = {}) {
  const repo = makeRepo({ "README.md": "# demo\n", ".harness/commands.yaml": COMMANDS, ...files });
  const f = fakeClis(scenario);
  const h = createHarness({ projectRoot: repo, home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
  const events: HarnessEvent[] = [];
  h.bus.subscribe((e) => {
    events.push(e);
    if (e.type === "approval.requested") {
      const kind = String(e.data.kind);
      const handler = auto[kind];
      if (handler) return void setImmediate(() => handler(e, h));
      setImmediate(() => h.bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId), choice: kind === "result" ? "approve" : undefined }));
    }
  });
  return { repo, f, h, events };
}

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
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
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
      expect(JSON.parse(c.argv[c.argv.indexOf("--settings") + 1]!)).toEqual({ permissions: { deny: ["command(*)", "write_file(*)"] } });
    }
    // workers run in worktrees, never in the main checkout
    for (const c of calls.filter((c) => c.role === "worker")) expect(c.cwd).not.toBe(repo);
    // workers get harness-mcp and never Bash
    const w = calls.find((c) => c.role === "worker")!;
    expect(w.argv[w.argv.indexOf("--disallowedTools") + 1]).toContain("Bash");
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
    expect(argv("plan_reviewer")).not.toContain("--settings");
    expect(argv("worker")).not.toContain("--dangerously-skip-permissions");
    expect(JSON.parse(argv("worker")[argv("worker").indexOf("--settings") + 1]!)).toEqual({ permissions: { deny: ["command(*)"] } });
    h.close();
  });

  it("runs the tests preset for a task that lists no checks", async () => {
    const { h, events } = setup({
      router: [route],
      scanner: [scan],
      planner: [{ questions: [], tasks: [task("t1", [], { checks: [] })] }],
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
    // user feedback becomes a confirmed studio lesson
    expect(h.orchestrator.journals.read("studio")[0]!.text).toContain("Not what I wanted");
    h.close();
  });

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

  it("turns final-review blockers into follow-up tasks when the user picks followup", async () => {
    let resultAsks = 0;
    const { repo, h, f, events } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [{ questions: [], tasks: [task("t1")] }, { questions: [], tasks: [task("fix-1", [], { files_in_scope: ["docs.md"], checks: ["lint"] })] }],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "good" } }, { structured: done("docs"), writes: { "docs.md": "documented" } }],
        reviewer: [accept],
        final_reviewer: [{ verdict: "reject", findings: [{ severity: "blocker", rationale: "No documentation was added." }], summary: "Missing docs." }, accept],
      },
      {},
      {
        result: (e, h) => {
          resultAsks++;
          expect(e.data.choices).toEqual(resultAsks === 1 ? ["approve", "reject", "followup"] : ["approve", "reject"]);
          h.bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId), choice: resultAsks === 1 ? "followup" : "approve" });
        },
      },
    );
    const s = await h.orchestrator.run({ prompt: "Add the feature with docs" });
    expect(s.status).toBe("promoted");
    expect(s.merged.sort()).toEqual(["fix-1", "t1"]);
    expect(readFileSync(join(repo, "docs.md"), "utf8")).toBe("documented");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(2);
    h.close();
  });

  const frScenario = (final_reviewer: unknown[]) => ({
    router: [route],
    scanner: [scan],
    planner: [{ questions: [], tasks: [task("t1")] }],
    plan_reviewer: [{ findings: [], summary: "ok" }],
    worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
    reviewer: [accept],
    final_reviewer,
  });
  const resultAsk = (events: HarnessEvent[]) => events.find((e) => e.type === "approval.requested" && e.data.kind === "result")!;
  const retryWarnings = (events: HarnessEvent[]) => events.filter((e) => e.type === "warning" && String(e.data.message).includes("retrying once"));

  it("retries the final review once after an infrastructure failure and uses its result", async () => {
    const { h, f, events } = setup(frScenario([{ cliError: "failed to start conversation" }, accept]));
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(1);
    expect(retryWarnings(events)).toHaveLength(1);
    expect(resultAsk(events).data.final_review_error).toBeUndefined();
    h.close();
  });

  it("reports final_review_error at approval after two infrastructure failures, and can still be approved", async () => {
    const { h, f, events } = setup(frScenario([{ cliError: "empty conversation id" }, { cliError: "empty conversation id" }, accept]));
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    const ask = resultAsk(events);
    expect(String(ask.data.final_review_error)).toContain("empty conversation id");
    expect(ask.data.final_review).toBeUndefined();
    expect(ask.data.choices).toEqual(["approve", "reject"]);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(0);
    h.close();
  });

  it("does not infra-retry an invalid final-review answer", async () => {
    const { h, f, events } = setup(frScenario([{ structured: { bogus: true } }, { structured: { bogus: true } }, accept]));
    await h.orchestrator.run({ prompt: "Add the feature" });
    expect(retryWarnings(events)).toHaveLength(0);
    // 2 = the invoker's own single resume on an invalid answer (pre-existing); the infra retry would make it 4
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(String(resultAsk(events).data.final_review_error)).toContain("schema");
    h.close();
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
