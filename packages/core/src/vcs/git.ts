import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { exec } from "../util/exec.js";
import { refSafe } from "../util/ids.js";
import type { EventBus } from "../events/bus.js";
import {
  formatTrailers,
  type MergeResult,
  type PromoteResult,
  type RunRecord,
  type VcsAdapter,
  type VcsCapabilities,
  type WorkEnv,
} from "./adapter.js";

export const GENERATED_EXCLUDES = [".harness/run/", ".harness/worktrees/", ".agents/plugins/helicon-*/"];

export class VcsError extends Error {}

/**
 * Git adapter (§3): hidden refs under refs/harness/, temporary-index
 * snapshots (include untracked files), cheap worktrees, merge-tree rebases.
 */
export class GitAdapter implements VcsAdapter {
  readonly name = "git" as const;
  readonly root: string;
  private identity?: NodeJS.ProcessEnv;

  constructor(
    root: string,
    private opts: { bus?: EventBus; worktreeDir?: string; extraExcludes?: string[] } = {},
  ) {
    this.root = resolve(root);
  }

  capabilities(): VcsCapabilities {
    return { cheapWorktrees: true, hiddenRefs: true, autoSync: false, editorRestartOnSwitch: false };
  }

  private async git(args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; check?: boolean; input?: string } = {}) {
    return exec("git", args, { cwd: o.cwd ?? this.root, env: { ...process.env, ...(await this.ident()), ...o.env }, check: o.check, input: o.input });
  }

  private async out(args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    return (await this.git(args, o)).stdout.trim();
  }

  private log(action: string, data: Record<string, unknown>): void {
    this.opts.bus?.emit({ type: "vcs.action", data: { vcs: "git", action, ...data } });
  }

  /** Commits need an identity even on machines without git config. */
  private async ident(): Promise<NodeJS.ProcessEnv> {
    if (this.identity) return this.identity;
    const get = async (k: string) =>
      (await exec("git", ["config", "--get", k], { cwd: this.root, check: false })).stdout.trim();
    const name = (await get("user.name")) || "Helicon Harness";
    const email = (await get("user.email")) || "harness@localhost";
    this.identity = {
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? name,
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? email,
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? name,
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? email,
    };
    return this.identity;
  }

  async isClean(dir = this.root): Promise<{ clean: boolean; entries: string[] }> {
    await this.ensureExcludes(dir);
    const s = await this.git(["status", "--porcelain", "--untracked-files=all"], { cwd: dir });
    const entries = s.stdout.split("\n").filter(Boolean);
    return { clean: entries.length === 0, entries };
  }

  async head(dir = this.root): Promise<{ sha: string; branch?: string }> {
    const sha = await this.out(["rev-parse", "HEAD"], { cwd: dir });
    const b = await this.git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: dir, check: false });
    return { sha, branch: b.code === 0 ? b.stdout.trim() : undefined };
  }

  private runRef(runId: string, leaf: string): string {
    return `refs/harness/runs/${refSafe(runId)}/${leaf}`;
  }

  private checkpointRef(run: RunRecord, taskId: string): string {
    return `refs/harness/checkpoints/${refSafe(run.runId)}/${refSafe(taskId)}`;
  }

  candidateRef(run: RunRecord, taskId: string, attempt: number, suffix = ""): string {
    return `refs/harness/candidates/${refSafe(run.runId)}/${refSafe(taskId)}-${attempt}${suffix}`;
  }

  async createRun(runId: string, opts: { snapshotDirty?: boolean } = {}): Promise<RunRecord> {
    const { clean, entries } = await this.isClean();
    let userSnapshot: string | undefined;
    if (!clean) {
      if (!opts.snapshotDirty) {
        throw new VcsError(`working tree is not clean (${entries.length} changes); commit or stash first:\n${entries.slice(0, 20).join("\n")}`);
      }
      const h = await this.head();
      const tree = await this.snapshotTree(this.root);
      userSnapshot = await this.commitTree(tree, [h.sha], `harness: user work before ${runId}`);
      await this.git(["update-ref", `refs/harness/user-snapshots/${refSafe(runId)}`, userSnapshot]);
    }
    const h = await this.head();
    if (!h.branch) throw new VcsError("HEAD is detached; check out the branch the run should land on");
    const run: RunRecord = {
      runId,
      base: h.sha,
      targetBranch: h.branch,
      targetSha: h.sha,
      integrationRef: this.runRef(runId, "integration"),
      runBranch: `harness/run-${refSafe(runId)}`,
      userSnapshot,
    };
    await this.git(["update-ref", this.runRef(runId, "base"), h.sha]);
    await this.git(["update-ref", run.integrationRef, h.sha]);
    await this.git(["update-ref", this.runRef(runId, "created"), h.sha, "-m", String(Date.now())]);
    this.log("run.created", { run: runId, base: h.sha, target: h.branch });
    return run;
  }

  async integrationTip(run: RunRecord): Promise<string> {
    return this.out(["rev-parse", run.integrationRef]);
  }

  async ensureExcludes(dir = this.root): Promise<void> {
    const p = await this.out(["rev-parse", "--git-path", "info/exclude"], { cwd: dir });
    const file = resolve(dir, p);
    mkdirSync(join(file, ".."), { recursive: true });
    const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
    const lines = new Set(cur.split("\n").map((l) => l.trim()));
    const add = [...GENERATED_EXCLUDES, ...(this.opts.extraExcludes ?? [])].filter((x) => !lines.has(x));
    if (add.length) appendFileSync(file, (cur && !cur.endsWith("\n") ? "\n" : "") + add.join("\n") + "\n");
  }

  /** Snapshots a working tree (tracked + untracked, minus ignored) into a tree object via a temporary index. */
  async snapshotTree(dir: string): Promise<string> {
    await this.ensureExcludes(dir);
    const gitDir = resolve(dir, await this.out(["rev-parse", "--git-dir"], { cwd: dir }));
    const idx = join(gitDir, `harness-index-${randomBytes(4).toString("hex")}`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      const hasHead = (await this.git(["rev-parse", "--verify", "-q", "HEAD"], { cwd: dir, check: false })).code === 0;
      if (hasHead) await this.git(["read-tree", "HEAD"], { cwd: dir, env });
      await this.git(["add", "-A", "--", "."], { cwd: dir, env });
      return await this.out(["write-tree"], { cwd: dir, env });
    } finally {
      if (existsSync(idx)) unlinkSync(idx);
    }
  }

  private async commitTree(tree: string, parents: string[], message: string): Promise<string> {
    return this.out(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  }

  async checkpoint(run: RunRecord, taskId: string, env: WorkEnv): Promise<string> {
    const tree = await this.snapshotTree(env.dir);
    const sha = await this.commitTree(tree, [env.base], `harness checkpoint ${run.runId}/${taskId}`);
    await this.git(["update-ref", this.checkpointRef(run, taskId), sha]);
    this.log("checkpoint.created", { run: run.runId, task: taskId, sha, tree });
    return sha;
  }

  /** Exact rollback: removes files added since the checkpoint and restores every checkpointed file. */
  async restore(run: RunRecord, taskId: string, env: WorkEnv): Promise<void> {
    const ref = this.checkpointRef(run, taskId);
    const cp = await this.out(["rev-parse", ref]);
    const cpTree = await this.out(["rev-parse", `${cp}^{tree}`]);
    const before = await this.snapshotTree(env.dir);
    const added = (await this.out(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", cpTree, before]))
      .split("\0")
      .filter(Boolean);
    for (const f of added) rmSync(join(env.dir, f), { force: true });
    const gitDir = resolve(env.dir, await this.out(["rev-parse", "--git-dir"], { cwd: env.dir }));
    const idx = join(gitDir, `harness-restore-${randomBytes(4).toString("hex")}`);
    try {
      await this.git(["read-tree", cpTree], { cwd: env.dir, env: { GIT_INDEX_FILE: idx } });
      await this.git(["checkout-index", "-a", "-f"], { cwd: env.dir, env: { GIT_INDEX_FILE: idx } });
    } finally {
      if (existsSync(idx)) unlinkSync(idx);
    }
    await this.git(["reset", "-q"], { cwd: env.dir });
    const after = await this.snapshotTree(env.dir);
    if (after !== cpTree) throw new VcsError(`restore of ${taskId} did not reproduce the checkpoint (${after} != ${cpTree})`);
    this.log("checkpoint.restored", { run: run.runId, task: taskId, sha: cp, removed: added.length });
  }

  /**
   * Saves the working-tree bytes of `files` (paths relative to env.dir) as a commit on a shelf ref.
   * Parent = checkpoint; tree = checkpoint tree with those files replaced. Blobs bypass every filter.
   */
  async shelve(run: RunRecord, taskId: string, env: WorkEnv, files: string[]): Promise<{ ref: string; sha: string; command: string }> {
    const cp = await this.out(["rev-parse", this.checkpointRef(run, taskId)]);
    const gitDir = resolve(env.dir, await this.out(["rev-parse", "--git-dir"], { cwd: env.dir }));
    const idx = join(gitDir, `harness-shelf-${randomBytes(4).toString("hex")}`);
    const o = { cwd: env.dir, env: { GIT_INDEX_FILE: idx } };
    const cpModes = await this.cpModes(cp, files, env.dir);
    try {
      await this.git(["read-tree", cp], o);
      for (const f of files) {
        const p = join(env.dir, f);
        if (!existsSync(p)) {
          await this.git(["update-index", "--force-remove", "--", f], o);
          continue;
        }
        const blob = await this.out(["hash-object", "-w", "--no-filters", "--", f], { cwd: env.dir });
        // Windows files carry no exec bit: keep the checkpoint's mode there.
        const exec = process.platform === "win32" ? cpModes.get(f) === "100755" : (lstatSync(p).mode & 0o111) !== 0;
        await this.git(["update-index", "--add", "--cacheinfo", `${exec ? "100755" : "100644"},${blob},${f}`], o);
      }
      const tree = await this.out(["write-tree"], o);
      const sha = await this.commitTree(tree, [cp], `harness shelf ${run.runId}/${taskId}`);
      const prefix = `refs/harness/shelves/${refSafe(run.runId)}/${refSafe(taskId)}`;
      let n = 1;
      while (await this.refExists(`${prefix}-${n}`)) n++;
      const ref = `${prefix}-${n}`;
      await this.git(["update-ref", ref, sha, ""]);
      const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
      const present = new Set((await this.out(["ls-tree", "-r", "--name-only", "-z", sha, "--", ...files], { cwd: env.dir })).split("\0"));
      const kept = files.filter((f) => present.has(f));
      // Empty-tree attr source + autocrlf off: no .gitattributes eol/filter conversion on write.
      const empty = (await this.git(["hash-object", "-t", "tree", "-w", "--stdin"], { input: "" })).stdout.trim(); // must exist as an object
      const command = `git -c core.autocrlf=false --attr-source=${empty} restore --source=${sha} --worktree -- ${kept.map(q).join(" ")}`;
      this.log("shelf.created", { run: run.runId, task: taskId, ref, sha, files: files.length });
      return { ref, sha, command };
    } finally {
      if (existsSync(idx)) unlinkSync(idx);
    }
  }

  private async cpModes(cp: string, files: string[], cwd: string): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    if (!files.length) return m;
    for (const l of (await this.out(["ls-tree", "-r", "-z", cp, "--", ...files], { cwd })).split("\0").filter(Boolean)) {
      m.set(l.slice(l.indexOf("\t") + 1), l.slice(0, 6));
    }
    return m;
  }

  /** Sets just `files` back to the checkpoint; paths the checkpoint lacks are deleted. */
  async revertFiles(run: RunRecord, taskId: string, env: WorkEnv, files: string[]): Promise<void> {
    if (!files.length) return;
    const cp = await this.out(["rev-parse", this.checkpointRef(run, taskId)]);
    const inCp = await this.cpModes(cp, files, env.dir);
    for (const f of files) if (!inCp.has(f)) rmSync(join(env.dir, f), { force: true });
    const have = files.filter((f) => inCp.has(f));
    if (!have.length) return;
    const gitDir = resolve(env.dir, await this.out(["rev-parse", "--git-dir"], { cwd: env.dir }));
    const idx = join(gitDir, `harness-revert-${randomBytes(4).toString("hex")}`);
    const o = { cwd: env.dir, env: { GIT_INDEX_FILE: idx } };
    try {
      await this.git(["read-tree", cp], o);
      await this.git(["checkout-index", "-f", "--", ...have], o);
    } finally {
      if (existsSync(idx)) unlinkSync(idx);
    }
  }

  async dropCheckpoint(run: RunRecord, taskId: string): Promise<void> {
    await this.git(["update-ref", "-d", this.checkpointRef(run, taskId)], { check: false });
  }

  async snapshotCandidate(run: RunRecord, taskId: string, attempt: number, env: WorkEnv, message: string): Promise<string> {
    const tree = await this.snapshotTree(env.dir);
    const sha = await this.commitTree(tree, [env.base], message);
    await this.git(["update-ref", this.candidateRef(run, taskId, attempt), sha]);
    this.log("candidate.created", { run: run.runId, task: taskId, attempt, sha, base: env.base });
    return sha;
  }

  private worktreeRoot(): string {
    // Not under .git: Claude Code treats that as sensitive and denies edits. Inside the root so node_modules still resolves.
    return this.opts.worktreeDir ?? join(this.root, ".harness", "worktrees");
  }

  async createIsolatedEnv(at: string, name: string, kind: "worktree" | "throwaway" = "worktree"): Promise<WorkEnv> {
    const dir = join(this.worktreeRoot(), `${refSafe(name)}-${randomBytes(3).toString("hex")}`);
    mkdirSync(this.worktreeRoot(), { recursive: true });
    await this.ensureExcludes();
    await this.git(["worktree", "add", "--detach", "--force", dir, at]);
    await this.ensureExcludes(dir);
    this.log("worktree.created", { dir, at, kind });
    return { dir, base: await this.out(["rev-parse", "HEAD"], { cwd: dir }), kind };
  }

  async removeEnv(env: WorkEnv): Promise<void> {
    if (env.kind === "main") return;
    await this.git(["worktree", "remove", "--force", env.dir], { check: false });
    if (existsSync(env.dir)) {
      try {
        this.rmTree(env.dir);
      } catch (err) {
        const message = `could not remove worktree folder ${env.dir}: ${err instanceof Error ? err.message : String(err)}`;
        this.opts.bus?.emit({ type: "warning", data: { source: "vcs", message } });
      }
    }
    await this.git(["worktree", "prune"], { check: false });
    this.log("worktree.removed", { dir: env.dir });
  }

  /** Deletes a tree without ever following links (lstat reports Windows junctions as symlinks). */
  private rmTree(p: string): void {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      try {
        unlinkSync(p);
      } catch {
        rmdirSync(p); // Windows directory links
      }
    } else if (st.isDirectory()) {
      for (const name of readdirSync(p)) this.rmTree(join(p, name));
      rmdirSync(p);
    } else unlinkSync(p);
  }

  async enterMain(run: RunRecord): Promise<WorkEnv> {
    const tip = await this.integrationTip(run);
    if (!run.mainSwitched) {
      const { clean, entries } = await this.isClean();
      if (!clean) throw new VcsError(`main checkout is dirty; refusing to switch it to the run branch:\n${entries.slice(0, 10).join("\n")}`);
      await this.git(["checkout", "-q", "-B", run.runBranch, tip]);
      run.mainSwitched = true;
      this.log("main.switched", { run: run.runId, branch: run.runBranch, sha: tip });
    } else {
      const h = await this.head();
      if (h.sha !== tip) await this.git(["merge", "--ff-only", "-q", tip]);
    }
    return { dir: this.root, base: tip, kind: "main" };
  }

  async leaveMain(run: RunRecord): Promise<void> {
    if (!run.mainSwitched) return;
    await this.git(["checkout", "-q", run.targetBranch]);
    await this.git(["branch", "-D", run.runBranch], { check: false });
    run.mainSwitched = false;
    this.log("main.restored", { run: run.runId, branch: run.targetBranch });
  }

  /** Moves the integration ref (and the main checkout, if it sits on the run branch). */
  private async advanceIntegration(run: RunRecord, from: string, to: string): Promise<void> {
    if (run.mainSwitched) {
      const h = await this.head();
      if (h.branch === run.runBranch) {
        if (h.sha === from) {
          // Working tree may already hold `to`'s tree (engine task approval): move branch + index only.
          const wt = await this.snapshotTree(this.root);
          const toTree = await this.out(["rev-parse", `${to}^{tree}`]);
          if (wt === toTree) await this.git(["reset", "-q", to]);
          else await this.git(["merge", "--ff-only", "-q", to]);
        } else throw new VcsError(`run branch at ${h.sha}, expected ${from}`);
      }
    }
    await this.git(["update-ref", run.integrationRef, to, from]);
  }

  async mergeCandidate(run: RunRecord, candidate: string, message: string): Promise<MergeResult> {
    const tip = await this.integrationTip(run);
    const parent = await this.out(["rev-parse", `${candidate}^`]);
    const tree = await this.out(["rev-parse", `${candidate}^{tree}`]);
    if (parent === tip) {
      const sha = await this.commitTree(tree, [tip], message);
      await this.advanceIntegration(run, tip, sha);
      this.log("candidate.merged", { run: run.runId, candidate, sha, fast_forward: true });
      return { status: "merged", sha, fastForward: true };
    }
    // Moved base: replay onto the new tip without touching any checkout.
    const r = await this.replay(parent, candidate, tip, message);
    if (r.status === "conflict") {
      this.log("candidate.conflict", { run: run.runId, candidate, onto: tip, files: r.files });
      return { status: "conflict", files: r.files, onto: tip };
    }
    const mine = await this.changedFiles(parent, candidate);
    const landed = new Set(await this.changedFiles(parent, tip));
    const overlap = mine.filter((f) => landed.has(f));
    this.log("candidate.rebased", { run: run.runId, candidate, rebased: r.sha, onto: tip, overlap });
    return { status: "rebased", rebased: r.sha, overlap, onto: tip };
  }

  /** Stores a rebased candidate under its own ref (`…-<attempt>-rebased`). */
  async storeRebased(run: RunRecord, taskId: string, attempt: number, sha: string, n = 1): Promise<string> {
    const ref = this.candidateRef(run, taskId, attempt, n > 1 ? `-rebased${n}` : "-rebased");
    await this.git(["update-ref", ref, sha]);
    return ref;
  }

  /** Re-applies the change base..commit onto `onto` using merge-tree (no worktree needed). */
  private async replay(base: string, commit: string, onto: string, message: string): Promise<{ status: "clean"; sha: string } | { status: "conflict"; files: string[] }> {
    const r = await this.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${base}`, onto, commit], { check: false });
    const lines = r.stdout.split("\n").filter(Boolean);
    if (r.code === 0) {
      const sha = await this.commitTree(lines[0]!, [onto], message);
      return { status: "clean", sha };
    }
    if (r.code === 1) return { status: "conflict", files: lines.slice(1) };
    throw new VcsError(`merge-tree failed: ${r.stderr}`);
  }

  async promote(run: RunRecord): Promise<PromoteResult> {
    const tip = await this.integrationTip(run);
    await this.leaveMain(run);
    const h = await this.head();
    if (h.branch !== run.targetBranch) await this.git(["checkout", "-q", run.targetBranch]);
    const cur = await this.out(["rev-parse", `refs/heads/${run.targetBranch}`]);
    if (cur !== run.targetSha) {
      // Moved-base policy at final approval: replay the run's commits onto the moved target.
      const commits = (await this.out(["rev-list", "--reverse", `${run.base}..${tip}`])).split("\n").filter(Boolean);
      let onto = cur;
      for (const c of commits) {
        const msg = await this.out(["log", "-1", "--format=%B", c]);
        const r = await this.replay(`${c}^`, c, onto, msg);
        if (r.status === "conflict") {
          this.log("promote.conflict", { run: run.runId, target: run.targetBranch, files: r.files });
          return { status: "moved", targetSha: cur, overlap: [], conflict: r.files };
        }
        onto = r.sha;
      }
      const mine = await this.changedFiles(run.base, tip);
      const landed = new Set(await this.changedFiles(run.base, cur));
      await this.git(["update-ref", this.runRef(run.runId, "promote-rebased"), onto]);
      this.log("promote.rebased", { run: run.runId, target_sha: cur, rebased: onto });
      return { status: "moved", targetSha: cur, rebased: onto, overlap: mine.filter((f) => landed.has(f)) };
    }
    await this.fastForwardTarget(run, cur, tip);
    return { status: "promoted", sha: tip };
  }

  async promoteRebased(run: RunRecord, sha: string): Promise<{ sha: string }> {
    const cur = await this.out(["rev-parse", `refs/heads/${run.targetBranch}`]);
    await this.fastForwardTarget(run, cur, sha);
    return { sha };
  }

  private async fastForwardTarget(run: RunRecord, from: string, to: string): Promise<void> {
    const h = await this.head();
    if (h.branch === run.targetBranch) {
      const { clean, entries } = await this.isClean();
      if (!clean) throw new VcsError(`target checkout is dirty; cannot fast-forward:\n${entries.slice(0, 10).join("\n")}`);
      if (h.sha !== from) throw new VcsError(`target moved during promotion`);
      await this.git(["merge", "--ff-only", "-q", to]);
    } else {
      await this.git(["update-ref", `refs/heads/${run.targetBranch}`, to, from]);
    }
    this.log("run.promoted", { run: run.runId, target: run.targetBranch, from, to });
  }

  async rollbackRun(run: RunRecord): Promise<void> {
    await this.leaveMain(run);
    const h = await this.head();
    if (h.branch !== run.targetBranch) await this.git(["checkout", "-q", run.targetBranch]);
    this.log("run.rolled_back", { run: run.runId, target: run.targetBranch });
  }

  async diff(a: string, b: string): Promise<string> {
    return (await this.git(["diff", "--no-color", "--binary", a, b])).stdout;
  }

  async changedFiles(a: string, b: string): Promise<string[]> {
    return (await this.out(["diff", "--name-only", "-z", a, b])).split("\0").filter(Boolean);
  }

  async syncTo(sha: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const h = await this.head();
    if (h.sha === sha) return { ok: true };
    const { clean } = await this.isClean();
    if (!clean) return { ok: false, reason: "main checkout is dirty" };
    if ((await this.git(["cat-file", "-e", `${sha}^{commit}`], { check: false })).code !== 0) {
      await this.git(["fetch", "--quiet", "origin", sha], { check: false });
    }
    const r = await this.git(["merge", "--ff-only", "-q", sha], { check: false });
    if (r.code !== 0) return { ok: false, reason: `cannot fast-forward to ${sha}: ${r.stderr.trim()}` };
    return { ok: true };
  }

  commitMetadata(trailers: Record<string, string>): string {
    return formatTrailers(trailers);
  }

  async gc(days: number): Promise<{ refs: number; worktrees: number }> {
    await this.git(["worktree", "prune"], { check: false });
    const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    const listed = new Set(
      (await this.out(["worktree", "list", "--porcelain"]))
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => norm(l.slice(9).trim())),
    );
    let worktrees = 0;
    const wroot = this.worktreeRoot();
    if (existsSync(wroot)) {
      for (const name of readdirSync(wroot)) {
        const dir = join(wroot, name);
        if (listed.has(norm(dir))) continue;
        try {
          this.rmTree(dir);
          worktrees++;
        } catch (err) {
          const message = `could not remove worktree folder ${dir}: ${err instanceof Error ? err.message : String(err)}`;
          this.opts.bus?.emit({ type: "warning", data: { source: "vcs", message } });
        }
      }
    }
    const list = await this.out(["for-each-ref", "--format=%(refname) %(creatordate:unix)", "refs/harness/"]);
    const cutoff = Date.now() / 1000 - days * 86400;
    let n = 0;
    for (const line of list.split("\n").filter(Boolean)) {
      const [ref, ts] = line.split(" ");
      if (ref!.startsWith("refs/harness/shelves/")) continue;
      if (Number(ts) < cutoff) {
        await this.git(["update-ref", "-d", ref!], { check: false });
        n++;
      }
    }
    return { refs: n, worktrees };
  }

  async refExists(ref: string): Promise<boolean> {
    return (await this.git(["rev-parse", "--verify", "-q", ref], { check: false })).code === 0;
  }

  async readTreeFiles(sha: string): Promise<string[]> {
    return (await this.out(["ls-tree", "-r", "--name-only", "-z", sha])).split("\0").filter(Boolean);
  }
}
