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

/**
 * Diversion adapter (§3a). Command syntax follows docs.diversion.dev
 * (agent-quickstart, worktrees, checkout, reset). Items the docs do not cover
 * (printing the current commit id, diff, status output format, merge conflict
 * output) are isolated in `DvFlavor` and must be confirmed in Spike #0.
 *
 * Mapping: no hidden refs → the run integration is a real branch
 * `harness/run-<id>`; candidates are commits on `harness/task-<id>-<attempt>`;
 * the checkpoint is the base commit (dirty-tree guard guarantees a clean start).
 */
export interface DvFlavor {
  binary: string;
  /** Command printing the current commit id (`dv.commit.<n>`). UNVERIFIED. */
  headCommand: string[];
  /** Regex extracting a commit id from command output. */
  commitIdPattern: RegExp;
  /** Command printing a diff between two refs. UNVERIFIED. */
  diffCommand?: (a: string, b: string) => string[];
  /** Status output lines that mean "clean". UNVERIFIED. */
  cleanPattern: RegExp;
  /** Size threshold (bytes) below which worktrees are allowed on Linux. */
  worktreeMaxBytes: number;
  linuxContentSharing: boolean;
  engine?: "unreal" | "unity";
}

export const DEFAULT_DV_FLAVOR: DvFlavor = {
  binary: "dv",
  headCommand: ["log", "-n", "1"],
  commitIdPattern: /dv\.commit\.\d+/,
  diffCommand: undefined,
  cleanPattern: /nothing to commit|no changes|clean/i,
  worktreeMaxBytes: 2 * 1024 ** 3,
  linuxContentSharing: false,
};

export class DiversionPromptError extends Error {}
export class DiversionUnsupported extends Error {}

export class DiversionAdapter implements VcsAdapter {
  readonly name = "diversion" as const;

  constructor(
    readonly root: string,
    private flavor: DvFlavor = DEFAULT_DV_FLAVOR,
    private bus?: EventBus,
  ) {}

  capabilities(): VcsCapabilities {
    const cheap = process.platform !== "linux" || this.flavor.linuxContentSharing;
    return { cheapWorktrees: cheap, hiddenRefs: false, autoSync: true, editorRestartOnSwitch: this.flavor.engine === "unreal" };
  }

  /** Always non-interactive; exit code 3 means a prompt was needed → harness bug, never retried with force. */
  private async dv(args: string[], cwd = this.root): Promise<string> {
    const r = await exec(this.flavor.binary, args, { cwd, env: { ...process.env, DIVERSION_NO_PROMPT: "1" }, check: false });
    this.bus?.emit({ type: "vcs.action", data: { vcs: "diversion", args, exit_code: r.code } });
    if (r.code === 3) throw new DiversionPromptError(`dv ${args.join(" ")} needed an answer (exit 3): ${r.stderr || r.stdout}`);
    if (r.code !== 0) throw new Error(`dv ${args.join(" ")} failed (${r.code}): ${r.stderr || r.stdout}`);
    return r.stdout;
  }

  async isClean(dir = this.root): Promise<{ clean: boolean; entries: string[] }> {
    const out = await this.dv(["status"], dir);
    const clean = this.flavor.cleanPattern.test(out);
    return { clean, entries: clean ? [] : out.split("\n").filter(Boolean) };
  }

  async head(dir = this.root): Promise<{ sha: string; branch?: string }> {
    const out = await this.dv(this.flavor.headCommand, dir);
    const m = out.match(this.flavor.commitIdPattern);
    if (!m) throw new DiversionUnsupported("could not read current commit id (configure DvFlavor.headCommand after Spike #0)");
    const b = out.match(/branch[:\s]+([^\s]+)/i);
    return { sha: m[0], branch: b?.[1] };
  }

  async createRun(runId: string): Promise<RunRecord> {
    const { clean } = await this.isClean();
    if (!clean) throw new Error("workspace is not clean");
    const h = await this.head();
    if (!h.branch) throw new Error("cannot determine the current branch");
    const runBranch = `harness/run-${refSafe(runId)}`;
    // The main checkout sits on the run branch, which only the harness commits to.
    await this.dv(["branch", "-c", runBranch]);
    return { runId, base: h.sha, targetBranch: h.branch, targetSha: h.sha, integrationRef: runBranch, runBranch, mainSwitched: true };
  }

  async integrationTip(run: RunRecord): Promise<string> {
    return (await this.head()).sha;
  }

  async ensureExcludes(): Promise<void> {
    // Diversion reads .dvignore; generated files live in .harness/run/ which projects add once.
  }

  async checkpoint(_run: RunRecord, _taskId: string, env: WorkEnv): Promise<string> {
    return env.base; // clean start guaranteed: the base commit is the checkpoint
  }

  async restore(_run: RunRecord, _taskId: string, env: WorkEnv): Promise<void> {
    // Restores to the latest commit's state, removing added files (dv reset --all --clean -f).
    await this.dv(["reset", "--all", "--clean", "-f"], env.dir);
  }

  async dropCheckpoint(): Promise<void> {}

  async snapshotCandidate(run: RunRecord, taskId: string, attempt: number, env: WorkEnv, message: string): Promise<string> {
    const branch = `harness/task-${refSafe(run.runId)}-${refSafe(taskId)}-${attempt}`;
    await this.dv(["branch", "-c", branch], env.dir);
    await this.dv(["commit", "-a", "-m", message], env.dir);
    const h = await this.head(env.dir);
    await this.dv(["checkout", run.runBranch], env.dir);
    return h.sha;
  }

  async createIsolatedEnv(at: string, name: string, kind: "worktree" | "throwaway" = "worktree"): Promise<WorkEnv> {
    if (!this.capabilities().cheapWorktrees && kind === "worktree") {
      throw new DiversionUnsupported("worktrees are full copies on Linux; parallel code tasks are off for Diversion projects");
    }
    const path = `../harness-wt-${refSafe(name)}`;
    await this.dv(["worktree", "add", path, "--ref", at]);
    return { dir: `${this.root}/${path}`, base: at, kind };
  }

  async removeEnv(env: WorkEnv): Promise<void> {
    if (env.kind === "main") return;
    await this.dv(["worktree", "remove", env.dir, "-f"]);
  }

  async enterMain(run: RunRecord): Promise<WorkEnv> {
    return { dir: this.root, base: await this.integrationTip(run), kind: "main" };
  }

  async leaveMain(run: RunRecord): Promise<void> {
    await this.dv(["checkout", run.targetBranch]);
  }

  async mergeCandidate(run: RunRecord, candidate: string, message: string): Promise<MergeResult> {
    // Sequential code tasks in one workspace: the base never moves between tasks.
    void message;
    const h = await this.head();
    return { status: "merged", sha: candidate === h.sha ? candidate : h.sha, fastForward: true };
  }

  async promote(run: RunRecord): Promise<PromoteResult> {
    await this.dv(["checkout", run.targetBranch]);
    const cur = (await this.head()).sha;
    if (cur !== run.targetSha) {
      // Common case on shared projects: teammates' commits auto-synced. Merge, then verify (never auto-resolve).
      try {
        await this.dv(["merge", run.runBranch]);
      } catch (e) {
        return { status: "moved", targetSha: cur, overlap: [], conflict: [(e as Error).message] };
      }
      return { status: "moved", targetSha: cur, rebased: (await this.head()).sha, overlap: [] };
    }
    await this.dv(["merge", run.runBranch]);
    return { status: "promoted", sha: (await this.head()).sha };
  }

  async promoteRebased(_run: RunRecord, sha: string): Promise<{ sha: string }> {
    return { sha };
  }

  async rollbackRun(run: RunRecord): Promise<void> {
    await this.dv(["checkout", run.targetBranch, "--discard-changes"]);
  }

  async diff(a: string, b: string): Promise<string> {
    if (!this.flavor.diffCommand) throw new DiversionUnsupported("diff command not configured (Spike #0)");
    return this.dv(this.flavor.diffCommand(a, b));
  }

  async changedFiles(a: string, b: string): Promise<string[]> {
    const d = await this.diff(a, b);
    return [...new Set([...d.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!))];
  }

  async syncTo(sha: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const h = await this.head();
    return h.sha === sha ? { ok: true } : { ok: false, reason: `workspace at ${h.sha}, expected ${sha}` };
  }

  commitMetadata(trailers: Record<string, string>): string {
    return formatTrailers(trailers);
  }

  async gc(): Promise<{ refs: number; worktrees: number }> {
    return { refs: 0, worktrees: 0 };
  }
}
