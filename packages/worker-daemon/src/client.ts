import { newId, sleep, type BlobStore, type CliRunner, type EventBus, type RunOutcome, type RunRequest, type WorkerCapabilities } from "@helicon/core";
import { HEADERS, type EventsResponse, type ReleaseLockRequest, type StatusResponse, type SyncMainRequest } from "./protocol.js";

export interface RemoteWorkerConfig {
  /** e.g. http://desktop:7433 (Tailscale MagicDNS name). */
  url: string;
  token: string;
  fleet: string;
  orchestratorId: string;
}

/** Orchestrator-side client for one worker daemon. */
export class WorkerClient {
  private lastSeq = 0;
  private pump?: Promise<void>;
  private doneWaiters = new Map<string, (o: RunOutcome) => void>();
  private stopped = false;

  constructor(
    readonly cfg: RemoteWorkerConfig,
    private bus: EventBus,
    private blobs?: BlobStore,
  ) {}

  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const r = await fetch(new URL(path, this.cfg.url), {
      method,
      headers: {
        authorization: `Bearer ${this.cfg.token}`,
        [HEADERS.fleet]: this.cfg.fleet,
        [HEADERS.orchestrator]: this.cfg.orchestratorId,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`worker ${this.cfg.url} ${path}: ${r.status} ${text}`);
    return JSON.parse(text) as T;
  }

  capabilities(): Promise<WorkerCapabilities> {
    return this.call("GET", "/v1/capabilities");
  }
  status(): Promise<StatusResponse> {
    return this.call("GET", "/v1/status");
  }
  syncMain(r: SyncMainRequest): Promise<{ ok: boolean; reason?: string }> {
    return this.call("POST", "/v1/sync_main", r);
  }
  acquireLock(project: string, run: string, task: string): Promise<{ ok: boolean }> {
    return this.call("POST", "/v1/acquire_lock", { project, run, task });
  }
  releaseLock(r: ReleaseLockRequest): Promise<{ ok: boolean }> {
    return this.call("POST", "/v1/release_lock", r);
  }

  /** Long-polls buffered events, re-emits them on the orchestrator's bus, then acks. Survives disconnects. */
  private startPump(): void {
    if (this.pump) return;
    this.pump = (async () => {
      let backoff = 500;
      while (!this.stopped) {
        try {
          const r = await this.call<EventsResponse>("GET", `/v1/events?after=${this.lastSeq}&wait=10000`);
          backoff = 500;
          for (const b of r.events) {
            this.bus.emit({ ...b.event, ts: b.event.ts });
            for (const h of b.event.blobs ?? []) await this.fetchBlob(h);
            this.lastSeq = b.seq;
          }
          const finished = r.done.filter((d) => this.doneWaiters.has(d.jobId));
          if (r.events.length || finished.length) await this.call("POST", "/v1/ack", { seq: this.lastSeq, done: finished.map((d) => d.jobId) });
          for (const d of finished) {
            this.doneWaiters.get(d.jobId)!(d.outcome);
            this.doneWaiters.delete(d.jobId);
          }
          if (!this.doneWaiters.size && !r.events.length) break;
        } catch {
          // network drop: events stay buffered on the worker and are replayed in order on reconnect
          await sleep(backoff);
          backoff = Math.min(30_000, backoff * 2);
        }
      }
      this.pump = undefined;
      if (this.doneWaiters.size && !this.stopped) this.startPump();
    })();
  }

  private async fetchBlob(hash: string): Promise<void> {
    if (!this.blobs || this.blobs.has(hash)) return;
    const r = await fetch(new URL(`/v1/blob/${encodeURIComponent(hash)}`, this.cfg.url), {
      headers: { authorization: `Bearer ${this.cfg.token}`, [HEADERS.fleet]: this.cfg.fleet, [HEADERS.orchestrator]: this.cfg.orchestratorId },
    }).catch(() => undefined);
    if (r?.ok) this.blobs.put(Buffer.from(await r.arrayBuffer()));
  }

  async run(req: RunRequest): Promise<RunOutcome> {
    const jobId = newId("job", 6);
    const { signal, ...wire } = req;
    const p = new Promise<RunOutcome>((resolve) => this.doneWaiters.set(jobId, resolve));
    await this.call("POST", "/v1/run_task", { jobId, request: wire });
    const onAbort = () => void this.call("POST", "/v1/cancel", { jobId }).catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    this.startPump();
    try {
      return await p;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  stop(): void {
    this.stopped = true;
  }
}

/** A CliRunner that executes on a remote worker daemon. */
export class RemoteRunner implements CliRunner {
  constructor(
    readonly cli: "claude" | "agy",
    private client: WorkerClient,
  ) {}
  run(req: RunRequest): Promise<RunOutcome> {
    return this.client.run(req);
  }
}
