import type { HarnessEvent, RunOutcome, RunRequest, WorkerCapabilities } from "@helicon/core";

/** RunRequest without the in-process parts (signal). Model entry travels as data. */
export type WireRunRequest = Omit<RunRequest, "signal">;

export interface BufferedEvent {
  seq: number;
  jobId?: string;
  event: HarnessEvent;
}

export interface JobDone {
  jobId: string;
  outcome: RunOutcome;
}

export interface EventsResponse {
  events: BufferedEvent[];
  done: JobDone[];
  lastSeq: number;
}

export interface StatusResponse {
  machine: string;
  ready: boolean;
  jobs: Array<{ jobId: string; cli: string; role: string; task?: string; startedAt: string }>;
  lock?: { project: string; task: string; run: string };
  orchestrator?: string;
  bufferedEvents: number;
}

export interface SyncMainRequest {
  project: string;
  sha: string;
}

export interface ReleaseLockRequest {
  project: string;
  run: string;
  task: string;
  decision: "approve" | "reject";
}

export type { WorkerCapabilities };

export const HEADERS = {
  fleet: "x-harness-fleet",
  orchestrator: "x-harness-orchestrator",
} as const;
