export interface VcsCapabilities {
  /** Worktrees share content (git: yes; Diversion on Linux: full copies). */
  cheapWorktrees: boolean;
  /** Hidden refs that don't show up as branches (git refs/harness/...). */
  hiddenRefs: boolean;
  /** Commits replicate automatically (Diversion). */
  autoSync: boolean;
  /** Switching branches needs an editor restart rather than a reload (Diversion + Unreal). */
  editorRestartOnSwitch: boolean;
}

export interface RunRecord {
  runId: string;
  /** Commit the run is based on. */
  base: string;
  /** Branch the user was on, and its SHA at run start. */
  targetBranch: string;
  targetSha: string;
  /** Where approved tasks accumulate. */
  integrationRef: string;
  /** Local-only branch the main checkout uses during engine tasks. */
  runBranch: string;
  /** Set once the main checkout was switched to the run branch. */
  mainSwitched?: boolean;
  userSnapshot?: string;
}

export interface WorkEnv {
  dir: string;
  /** Commit the environment started from (candidate parent). */
  base: string;
  kind: "worktree" | "throwaway" | "main";
}

export type MergeResult =
  | { status: "merged"; sha: string; fastForward: boolean }
  /** Integration moved: candidate was rebased and must be verified in that form before merging. */
  | { status: "rebased"; rebased: string; overlap: string[]; onto: string }
  | { status: "conflict"; files: string[]; onto: string };

export type PromoteResult =
  | { status: "promoted"; sha: string }
  | { status: "moved"; targetSha: string; rebased?: string; overlap: string[]; conflict?: string[] };

export interface VcsAdapter {
  readonly name: "git" | "diversion";
  readonly root: string;
  capabilities(): VcsCapabilities;
  isClean(dir?: string): Promise<{ clean: boolean; entries: string[] }>;
  head(dir?: string): Promise<{ sha: string; branch?: string }>;
  /** Records run base + target branch and creates the integration ref. */
  createRun(runId: string, opts?: { snapshotDirty?: boolean }): Promise<RunRecord>;
  integrationTip(run: RunRecord): Promise<string>;
  /** Adds generated paths (.harness/run/) to the exclude file. */
  ensureExcludes(dir?: string): Promise<void>;
  checkpoint(run: RunRecord, taskId: string, env: WorkEnv): Promise<string>;
  restore(run: RunRecord, taskId: string, env: WorkEnv): Promise<void>;
  dropCheckpoint(run: RunRecord, taskId: string): Promise<void>;
  snapshotCandidate(run: RunRecord, taskId: string, attempt: number, env: WorkEnv, message: string): Promise<string>;
  createIsolatedEnv(at: string, name: string, kind?: "worktree" | "throwaway"): Promise<WorkEnv>;
  removeEnv(env: WorkEnv): Promise<void>;
  /** Puts the main checkout on the run branch at the integration tip (first engine task). */
  enterMain(run: RunRecord): Promise<WorkEnv>;
  /** Switches the main checkout back to the target branch. */
  leaveMain(run: RunRecord): Promise<void>;
  /** Task approval: candidate → integration (moved-base policy when it can't fast-forward). */
  mergeCandidate(run: RunRecord, candidate: string, message: string, opts?: { taskId?: string; attempt?: number }): Promise<MergeResult>;
  promote(run: RunRecord): Promise<PromoteResult>;
  /** Fast-forwards the target to a verified rebased integration result after a moved base. */
  promoteRebased(run: RunRecord, sha: string): Promise<{ sha: string }>;
  rollbackRun(run: RunRecord): Promise<void>;
  diff(a: string, b: string): Promise<string>;
  changedFiles(a: string, b: string): Promise<string[]>;
  syncTo(sha: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  commitMetadata(trailers: Record<string, string>): string;
  /** Deletes harness refs older than `days`. */
  gc(days: number): Promise<{ refs: number; worktrees: number }>;
}

export function formatTrailers(trailers: Record<string, string>): string {
  return Object.entries(trailers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}
