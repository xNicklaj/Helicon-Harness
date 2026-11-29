import type { CliRunner, RunOutcome, RunRequest } from "../runners/types.js";

/**
 * WorkerTransport (§4): how a CLI run reaches the machine that executes it.
 * Local now; the remote transport (worker daemon over HTTP on the private
 * network) implements the same interface.
 */
export interface WorkerTransport {
  readonly machine: string;
  capabilities(): Promise<WorkerCapabilities>;
  runner(cli: "claude" | "agy"): CliRunner;
}

export interface WorkerCapabilities {
  machine: string;
  os: string;
  clis: Array<{ cli: "claude" | "agy"; version?: string; available: boolean }>;
  engines: Array<{ engine: "unreal" | "unity"; version?: string }>;
  openProjects: string[];
}

export class LocalTransport implements WorkerTransport {
  constructor(
    readonly machine: string,
    private runners: Record<"claude" | "agy", CliRunner>,
    private caps: () => Promise<WorkerCapabilities>,
  ) {}
  capabilities(): Promise<WorkerCapabilities> {
    return this.caps();
  }
  runner(cli: "claude" | "agy"): CliRunner {
    return this.runners[cli];
  }
}

/** Runner that forwards to a transport (lets the orchestrator stay location-agnostic). */
export class TransportRunner implements CliRunner {
  constructor(
    readonly cli: "claude" | "agy",
    private t: WorkerTransport,
  ) {}
  run(req: RunRequest): Promise<RunOutcome> {
    return this.t.runner(this.cli).run(req);
  }
}
