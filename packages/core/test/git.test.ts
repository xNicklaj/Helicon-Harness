import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventBus, GitAdapter } from "../src/index.js";
import { git, makeRepo } from "./helpers.js";

const forced = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  // Pretend the folder survived `git worktree remove` and cannot be inspected, so the fallback fails.
  return {
    ...real,
    existsSync: (p: string) => (forced.dir && p === forced.dir ? true : real.existsSync(p)),
    lstatSync: ((p: string, ...a: never[]) => {
      if (forced.dir && p === forced.dir) throw new Error("EPERM: forced failure");
      return (real.lstatSync as (...x: unknown[]) => unknown)(p, ...a);
    }) as typeof real.lstatSync,
  };
});

describe("removeEnv with directory links", () => {
  async function setup(link: (wt: string, pkg: string) => string, bus?: EventBus) {
    const repo = makeRepo();
    const g = new GitAdapter(repo, { bus });
    const env = await g.createIsolatedEnv(git(repo, "rev-parse", "HEAD"), "t1");
    mkdirSync(join(env.dir, "node_modules/@helicon"), { recursive: true });
    const pkg = join(env.dir, "packages/core");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "f.txt"), "x");
    const target = link(env.dir, pkg);
    symlinkSync(target, join(env.dir, "node_modules/@helicon/core"), "junction");
    return { g, env, pkg };
  }

  it("removes a worktree whose node_modules link dangles", async () => {
    const { g, env, pkg } = await setup((_, p) => p);
    rmSync(pkg, { recursive: true, force: true });
    await g.removeEnv(env);
    expect(existsSync(env.dir)).toBe(false);
  });

  it("removes a worktree whose node_modules link is live", async () => {
    const { g, env } = await setup((_, p) => p);
    await g.removeEnv(env);
    expect(existsSync(env.dir)).toBe(false);
  });

  it("never follows a link to a folder outside the worktree", async () => {
    const outside = mkdtempSync(join(tmpdir(), "helicon-outside-"));
    writeFileSync(join(outside, "keep.txt"), "keep");
    try {
      const { g, env } = await setup(() => outside);
      await g.removeEnv(env);
      expect(existsSync(env.dir)).toBe(false);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("warns instead of throwing when the folder cannot be removed", async () => {
    const bus = new EventBus();
    const events: { type: string; data: Record<string, unknown> }[] = [];
    bus.subscribe((e) => events.push(e as never));
    const { g, env } = await setup((_, p) => p, bus);
    forced.dir = env.dir;
    try {
      await expect(g.removeEnv(env)).resolves.toBeUndefined();
    } finally {
      forced.dir = "";
    }
    const w = events.find((e) => e.type === "warning");
    expect(w?.data.source).toBe("vcs");
    expect(String(w?.data.message)).toContain(env.dir);
  });
});

describe("gc of stale worktree folders", () => {
  it("removes unlisted folders (links unfollowed), keeps live worktrees", async () => {
    const repo = makeRepo();
    const g = new GitAdapter(repo);
    const live = await g.createIsolatedEnv(git(repo, "rev-parse", "HEAD"), "live");
    const root = join(live.dir, "..");
    const outside = mkdtempSync(join(tmpdir(), "helicon-outside-"));
    writeFileSync(join(outside, "keep.txt"), "keep");
    try {
      const stray = join(root, "stray");
      mkdirSync(join(stray, "node_modules/@helicon"), { recursive: true });
      symlinkSync(join(stray, "gone"), join(stray, "node_modules/@helicon/core"), "junction");
      symlinkSync(outside, join(stray, "node_modules/@helicon/out"), "junction");
      const r = await g.gc(30);
      expect(r.worktrees).toBe(1);
      expect(existsSync(stray)).toBe(false);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
      expect(existsSync(join(live.dir, "README.md")) || existsSync(live.dir)).toBe(true);
      expect(git(repo, "worktree", "list", "--porcelain").toLowerCase().replaceAll("\\", "/")).toContain(
        live.dir.toLowerCase().replaceAll("\\", "/"),
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("git adapter", () => {
  it("refuses a dirty tree, ignores .harness/run", async () => {
    const repo = makeRepo();
    const g = new GitAdapter(repo);
    mkdirSync(join(repo, ".harness/run"), { recursive: true });
    writeFileSync(join(repo, ".harness/run/x.json"), "{}");
    expect((await g.isClean()).clean).toBe(true);
    writeFileSync(join(repo, "dirty.txt"), "x");
    await expect(g.createRun("run_a")).rejects.toThrow(/not clean/);
    const run = await g.createRun("run_b", { snapshotDirty: true });
    expect(run.userSnapshot).toBeTruthy();
  });

  it("keeps worktrees out of .git (Claude refuses to edit there) and out of git status", async () => {
    const repo = makeRepo();
    const g = new GitAdapter(repo);
    const env = await g.createIsolatedEnv(git(repo, "rev-parse", "HEAD"), "t1");
    expect(env.dir.startsWith(join(repo, ".harness", "worktrees"))).toBe(true);
    expect((await g.isClean()).clean).toBe(true);
    await g.removeEnv(env);
    expect(existsSync(env.dir)).toBe(false);
  });

  it("records the run base and never moves the user's branch before promotion", async () => {
    const repo = makeRepo();
    const g = new GitAdapter(repo);
    const base = git(repo, "rev-parse", "HEAD");
    const run = await g.createRun("run_1");
    expect(run).toMatchObject({ base, targetBranch: "main", targetSha: base });
    const env = await g.createIsolatedEnv(base, "t1");
    writeFileSync(join(env.dir, "new.txt"), "untracked file\n");
    writeFileSync(join(env.dir, "README.md"), "# changed\n");
    const cand = await g.snapshotCandidate(run, "t1", 1, env, "task 1");
    await g.removeEnv(env);
    expect(await g.readTreeFiles(cand)).toEqual(expect.arrayContaining(["new.txt", "README.md"]));
    const m = await g.mergeCandidate(run, cand, "Task one\n\nHarness-Task: t1\n");
    expect(m).toMatchObject({ status: "merged", fastForward: true });
    expect(git(repo, "rev-parse", "main")).toBe(base);
    expect(git(repo, "log", "-1", "--format=%B", run.integrationRef)).toContain("Harness-Task: t1");
    const p = await g.promote(run);
    expect(p.status).toBe("promoted");
    expect(git(repo, "rev-parse", "main")).toBe(await g.integrationTip(run));
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("untracked file\n");
  });

  it("rebases a candidate when the integration ref moved (clean, overlap, conflict)", async () => {
    const repo = makeRepo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "1\n2\n3\n4\n5\n6\n7\n8\n" });
    const g = new GitAdapter(repo);
    const run = await g.createRun("run_2");
    const e1 = await g.createIsolatedEnv(run.base, "t1");
    const e2 = await g.createIsolatedEnv(run.base, "t2");
    const e3 = await g.createIsolatedEnv(run.base, "t3");
    const e4 = await g.createIsolatedEnv(run.base, "t4");
    writeFileSync(join(e1.dir, "a.txt"), "A\n");
    writeFileSync(join(e1.dir, "c.txt"), "ONE\n2\n3\n4\n5\n6\n7\n8\n");
    writeFileSync(join(e2.dir, "b.txt"), "B\n");
    writeFileSync(join(e3.dir, "a.txt"), "conflict\n");
    writeFileSync(join(e4.dir, "c.txt"), "1\n2\n3\n4\n5\n6\n7\nEIGHT\n");
    const c1 = await g.snapshotCandidate(run, "t1", 1, e1, "t1");
    const c2 = await g.snapshotCandidate(run, "t2", 1, e2, "t2");
    const c3 = await g.snapshotCandidate(run, "t3", 1, e3, "t3");
    const c4 = await g.snapshotCandidate(run, "t4", 1, e4, "t4");
    for (const e of [e1, e2, e3, e4]) await g.removeEnv(e);
    expect((await g.mergeCandidate(run, c1, "t1")).status).toBe("merged");
    const r2 = await g.mergeCandidate(run, c2, "t2");
    expect(r2).toMatchObject({ status: "rebased", overlap: [] });
    if (r2.status !== "rebased") throw new Error();
    expect((await g.mergeCandidate(run, r2.rebased, "t2")).status).toBe("merged");
    const r3 = await g.mergeCandidate(run, c3, "t3");
    expect(r3).toMatchObject({ status: "conflict", files: ["a.txt"] });
    const r4 = await g.mergeCandidate(run, c4, "t4");
    expect(r4).toMatchObject({ status: "rebased", overlap: ["c.txt"] });
    // reviewed sha and merged sha differ; the user's branch is untouched
    expect(git(repo, "rev-parse", "main")).toBe(run.base);
  });

  it("checkpoints and restores the main checkout exactly (engine tasks)", async () => {
    const repo = makeRepo({ "keep.txt": "k\n", "gone.txt": "g\n" });
    const g = new GitAdapter(repo);
    const run = await g.createRun("run_3");
    const env = await g.enterMain(run);
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe(run.runBranch);
    await g.checkpoint(run, "e1", env);
    writeFileSync(join(repo, "keep.txt"), "modified\n");
    git(repo, "rm", "-q", "gone.txt");
    mkdirSync(join(repo, "Content"), { recursive: true });
    writeFileSync(join(repo, "Content/new.uasset"), "bin");
    await g.restore(run, "e1", env);
    expect(readFileSync(join(repo, "keep.txt"), "utf8")).toBe("k\n");
    expect(existsSync(join(repo, "gone.txt"))).toBe(true);
    expect(existsSync(join(repo, "Content/new.uasset"))).toBe(false);
    expect((await g.isClean()).clean).toBe(true);
    // accepted engine change: commit onto integration, run branch follows
    writeFileSync(join(repo, "keep.txt"), "accepted\n");
    const cand = await g.snapshotCandidate(run, "e1", 2, env, "e1");
    const m = await g.mergeCandidate(run, cand, "engine task");
    expect(m.status).toBe("merged");
    expect((await g.isClean()).clean).toBe(true);
    expect(git(repo, "rev-parse", "HEAD")).toBe(await g.integrationTip(run));
    await g.rollbackRun(run);
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readFileSync(join(repo, "keep.txt"), "utf8")).toBe("k\n");
    expect(git(repo, "branch", "--list", run.runBranch)).toBe("");
  });

  it("applies the moved-base policy at promotion", async () => {
    const repo = makeRepo({ "a.txt": "a\n", "b.txt": "b\n" });
    const g = new GitAdapter(repo);
    const run = await g.createRun("run_4");
    const env = await g.createIsolatedEnv(run.base, "t1");
    writeFileSync(join(env.dir, "a.txt"), "A\n");
    const c = await g.snapshotCandidate(run, "t1", 1, env, "t1");
    await g.removeEnv(env);
    await g.mergeCandidate(run, c, "t1 msg");
    // user commits on main meanwhile
    writeFileSync(join(repo, "b.txt"), "B by user\n");
    git(repo, "commit", "-qam", "user work");
    const p = await g.promote(run);
    expect(p).toMatchObject({ status: "moved", overlap: [] });
    if (p.status !== "moved" || !p.rebased) throw new Error();
    await g.promoteRebased(run, p.rebased);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("A\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("B by user\n");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("t1 msg");
  });
});
