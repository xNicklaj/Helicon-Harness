import type { EventBus } from "../events/bus.js";
import type { Family, ScanSummary, TaskSpec } from "../schemas/index.js";
import type { RunRecord } from "../vcs/adapter.js";
import type { OwnedLock } from "../util/async.js";
import type { RoleInvoker } from "./invoker.js";
import type { Project } from "./project.js";
import type { Journals } from "../personas/journal.js";

export class CancelledError extends Error {
  constructor(msg = "cancelled") {
    super(msg);
  }
}

export interface MergedTask {
  task: TaskSpec;
  sha: string;
  reviewedSha: string;
  authors: Array<{ model: string; cli: string; family: Family }>;
  reviewers: Array<{ model: string; cli: string; family: Family }>;
  attempts: number;
}

export interface RunContext {
  project: Project;
  bus: EventBus;
  invoker: RoleInvoker;
  run: RunRecord;
  request: string;
  /** Staged attachments dir for file-tool roles; undefined when nothing was staged. */
  addDirs?: string[];
  scan?: ScanSummary;
  mainLock: OwnedLock;
  signal: AbortSignal;
  merged: Map<string, MergedTask>;
  /** Files a user changed in the main checkout during an engine task (reported by the UI watcher). */
  userEdits: Map<string, string[]>;
  /** Serializes integration-ref updates. */
  mergeLock: OwnedLock;
  /** Serializes command-preset check runs across parallel tasks so heavy test suites don't starve each other. */
  checkLock?: OwnedLock;
  journals?: Journals;
}

export function ids(ctx: RunContext, task?: string, attempt?: number) {
  return { run: ctx.run.runId, task, attempt };
}
