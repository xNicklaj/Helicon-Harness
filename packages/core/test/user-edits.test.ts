import { describe, expect, it, vi } from "vitest";
import { GitAdapter } from "../src/vcs/git.js";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createHarness, type HarnessEvent } from "../src/index.js";
import { fakeClis, git, makeRepo, tmp } from "./helpers.js";

// Edits made in the main checkout during an engine task are saved under refs/harness/shelves/ before any restore.

const route = { complexity: "normal", planning_tier: "frontier", rationale: "multi-step" };
const scan = { engine: "none", summary: "Tiny repo with a README." };
const engineTask = { id: "e1", goal: "Do e1", kind: "engine", worker: "gemini", depends_on: [], files_in_scope: ["feature.txt"], acceptance_criteria: ["ok"], checks: ["lint"] };
const accept = { verdict: "accept", findings: [], summary: "ok" };
const reject = { verdict: "reject", findings: [{ severity: "blocker", file: "feature.txt", rationale: "No." }], summary: "No." };
const result = (status: string) => ({ task_id: "$TASK", status, summary: "s", files_changed: ["feature.txt"], commands_run: [] });

const EDITS = { "feature.txt": "my tracked edit\n", "notes/mine.txt": "my new untracked file\n" };
const blobHash = (content: string) => execFileSync("git", ["hash-object", "--no-filters", "--stdin"], { input: content, encoding: "utf8" }).trim();

async function scenario(worker: unknown[], reviewer: unknown[], userEdit?: string) {
  const repo = makeRepo({
    "README.md": "# demo\n",
    "feature.txt": "original\n",
    ".harness/commands.yaml": `lint:\n  run: 'node -e ""'\n`,
    ".harness/project.yaml": "engine: unity\neditor:\n  cli:\n    save_all: 'node -e \"\"'\n    revert_unsaved: 'node -e \"\"'\n    reload: 'node -e \"\"'\n",
  });
  const f = fakeClis({
    router: [route], scanner: [scan],
    planner: [{ questions: [], tasks: [engineTask] }],
    plan_reviewer: [{ findings: [], summary: "ok" }],
    worker, reviewer, final_reviewer: [accept],
  });
  const h = createHarness({ projectRoot: repo, home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
  const events: HarnessEvent[] = [];
  let reported = false;
  let sawEdits = false; // the fake worker really wrote both files into the main checkout
  h.bus.subscribe((e) => {
    events.push(e);
    if (e.type === "attempt.started" && !reported) {
      reported = true;
      h.orchestrator.reportUserEdit(e.run!, "e1", Object.keys(EDITS));
      const t = setInterval(() => {
        if (Object.entries(EDITS).every(([p, c]) => existsSync(join(repo, p)) && readFileSync(join(repo, p), "utf8") === c)) {
          sawEdits = true;
          clearInterval(t);
        }
      }, 1);
      setTimeout(() => clearInterval(t), 20000).unref();
    }
    if (e.type === "approval.requested") {
      const kind = String(e.data.kind);
      const id = String(e.data.approvalId);
      setImmediate(() => {
        if (kind === "user_edit") h.bus.respond(userEdit === "abort" ? { type: "approval.denied", approvalId: id } : { type: "approval.granted", approvalId: id, choice: userEdit });
        else h.bus.respond({ type: "approval.granted", approvalId: id, choice: kind === "result" ? "approve" : undefined });
      });
    }
  });
  await h.orchestrator.run({ prompt: "Edit in the editor" }).catch(() => undefined);
  h.close();

  // The test setup worked: worker ran, wrote the files, and the user was asked (or the worker failed before asking).
  expect(f.calls().some((c) => c.role === "worker" && c.cwd === repo)).toBe(true);
  expect(sawEdits).toBe(true);
  return { repo, events };
}

/** Every blob reachable from any ref under refs/harness/shelves/. */
function shelved(repo: string): Set<string> {
  const refs = git(repo, "for-each-ref", "--format=%(refname)", "refs/harness/shelves/").split("\n").filter(Boolean);
  const out = new Set<string>();
  for (const r of refs) for (const l of git(repo, "rev-list", "--objects", r).split("\n")) out.add(l.split(" ")[0]!);
  return out;
}

function expectShelved(repo: string) {
  const have = shelved(repo);
  for (const [p, c] of Object.entries(EDITS)) expect(have.has(blobHash(c)), `${p} (${blobHash(c)}) is reachable from refs/harness/shelves/`).toBe(true);
}

const writes = (w: Record<string, string>) => ({ writes: w });

const ev = (events: HarnessEvent[], type: string) => events.filter((e) => e.type === type);
const asked = (events: HarnessEvent[]) => ev(events, "approval.requested").find((e) => e.data.kind === "user_edit")!;

describe("shelve choice", () => {
  it("shelves, reverts the files, and the task goes on to review", async () => {
    const { repo, events } = await scenario([{ structured: result("done"), ...writes(EDITS) }], [accept], "shelve");
    const q = asked(events);
    expect(q.data.choices).toEqual(["keep", "shelve", "abort"]);
    expect(String(q.data.message)).toContain("the shelf holds the whole file"); // agent's files_changed includes feature.txt
    const [s] = ev(events, "user.edits_shelved");
    expect(s!.data.reason).toBe("shelve");
    expect(s!.data.whole_files).toEqual(["feature.txt"]);
    expect(String(s!.data.ref)).toMatch(/^refs\/harness\/shelves\//);
    expect(git(repo, "rev-parse", String(s!.data.ref))).toBe(String(s!.data.sha));
    expectShelved(repo);
    const msg = ev(events, "studio.message").find((e) => String(e.data.text).includes(String(s!.data.ref)));
    expect(String(msg!.data.text)).toContain(String(s!.data.command));
    expect(ev(events, "user.edit_detected")[0]!.data).toMatchObject({ choice: "shelve", ref: s!.data.ref });
    // Candidate is at the checkpoint state for those files, and review ran.
    const cand = String(ev(events, "attempt.resolved").find((e) => e.data.candidate)!.data.candidate);
    expect(git(repo, "show", `${cand}:feature.txt`)).toBe("original");
    expect(() => git(repo, "cat-file", "-e", `${cand}:notes/mine.txt`)).toThrow();
    expect(ev(events, "review.verdict").length).toBeGreaterThan(0);
  });

  it("non-git VCS: choices stay keep/abort and shelve is never called", async () => {
    const orig = Object.getOwnPropertyDescriptor(GitAdapter, Symbol.hasInstance);
    const spy = vi.spyOn(GitAdapter.prototype, "shelve");
    Object.defineProperty(GitAdapter, Symbol.hasInstance, { value: () => false, configurable: true });
    try {
      const { events } = await scenario([{ structured: result("done"), ...writes(EDITS) }], [accept], "keep");
      expect(asked(events).data.choices).toEqual(["keep", "abort"]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      if (orig) Object.defineProperty(GitAdapter, Symbol.hasInstance, orig);
      else delete (GitAdapter as unknown as Record<symbol, unknown>)[Symbol.hasInstance];
      spy.mockRestore();
    }
  });
});

describe("user edits in the main checkout survive rollbackEnv", () => {
  it("worker fails before the question", async () => {
    const { repo, events } = await scenario(
      [{ structured: result("failed"), ...writes(EDITS) }, { structured: result("done"), ...writes({ "feature.txt": "agent\n" }) }],
      [accept],
    );
    expect(events.some((e) => e.type === "approval.requested" && e.data.kind === "user_edit")).toBe(false);
    expectShelved(repo);
  });

  it("abort", async () => {
    const { repo, events } = await scenario([{ structured: result("done"), ...writes(EDITS) }], [accept], "abort");
    expect(events.some((e) => e.type === "approval.requested" && e.data.kind === "user_edit")).toBe(true);
    expectShelved(repo);
  });

  it("kept, then the reviewer rejects the candidate", async () => {
    const { repo, events } = await scenario(
      [{ structured: result("done"), ...writes(EDITS) }, { structured: result("done"), ...writes({ "feature.txt": "agent\n" }) }],
      [reject, accept],
      "keep",
    );
    expect(events.some((e) => e.type === "approval.requested" && e.data.kind === "user_edit")).toBe(true);
    expect(events.some((e) => e.type === "review.verdict")).toBe(true);
    expectShelved(repo);
  });
});
