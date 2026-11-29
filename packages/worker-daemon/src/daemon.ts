import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, platform } from "node:os";
import { timingSafeEqual } from "node:crypto";
import {
  AgyRunner,
  BlobStore,
  ClaudeRunner,
  EventBus,
  GitAdapter,
  exec,
  newId,
  type CliRunner,
  type EditorHooks,
  type HarnessEvent,
  type RunOutcome,
  type WorkEnv,
  type WorkerCapabilities,
} from "@helicon/core";
import { HEADERS, type BufferedEvent, type EventsResponse, type JobDone, type ReleaseLockRequest, type StatusResponse, type SyncMainRequest, type WireRunRequest } from "./protocol.js";

export interface DaemonProject {
  name: string;
  root: string;
  editor?: EditorHooks;
}

export interface DaemonOptions {
  machine?: string;
  fleet: string;
  token: string;
  stateDir: string;
  projects: DaemonProject[];
  binaries?: { claude?: string; agy?: string };
  runners?: Partial<Record<"claude" | "agy", CliRunner>>;
  /** Orchestrator lease: another orchestrator may take over only after this much silence. */
  leaseMs?: number;
  /** Optional peer check, e.g. Tailscale identity via `tailscale whois`. */
  verifyPeer?: (remoteAddress: string | undefined) => Promise<boolean>;
}

/**
 * Worker daemon (§8). Runs CLI runners locally with this machine's own
 * logged-in claude/agy; credentials never leave the machine. Events are
 * buffered durably until the orchestrator acknowledges them.
 */
export class WorkerDaemon {
  readonly machine: string;
  private bus: EventBus;
  private runners: Record<"claude" | "agy", CliRunner>;
  private blobs: BlobStore;
  private buffer: BufferedEvent[] = [];
  private seq = 0;
  private done: JobDone[] = [];
  private jobs = new Map<string, { controller: AbortController; cli: string; role: string; task?: string; startedAt: string; jobId: string }>();
  private currentJob?: string;
  private orchestrator?: { id: string; lastSeen: number };
  private lock?: { project: string; task: string; run: string };
  private ready = false;
  private server?: Server;
  private bufferFile: string;
  private waiters = new Set<() => void>();

  constructor(private o: DaemonOptions) {
    this.machine = o.machine ?? hostname();
    mkdirSync(o.stateDir, { recursive: true });
    this.bufferFile = join(o.stateDir, "event-buffer.jsonl");
    this.blobs = new BlobStore(join(o.stateDir, "blobs"));
    this.loadBuffer();
    this.bus = new EventBus({ machine: this.machine });
    this.bus.subscribe((e) => this.push(e));
    const history = { putBlob: (s: string) => this.blobs.put(s) } as unknown as ConstructorParameters<typeof ClaudeRunner>[1]["history"];
    this.runners = {
      claude: o.runners?.claude ?? new ClaudeRunner(this.bus, { binary: o.binaries?.claude ?? "claude", history, machine: this.machine }),
      agy: o.runners?.agy ?? new AgyRunner(this.bus, { binary: o.binaries?.agy ?? "agy", history, machine: this.machine }),
    };
  }

  private loadBuffer(): void {
    if (!existsSync(this.bufferFile)) return;
    for (const l of readFileSync(this.bufferFile, "utf8").split("\n").filter(Boolean)) {
      const b = JSON.parse(l) as BufferedEvent | { ack: number } | { done: JobDone };
      if ("ack" in b) this.buffer = this.buffer.filter((x) => x.seq > b.ack);
      else if ("done" in b) this.done.push(b.done);
      else {
        this.buffer.push(b);
        this.seq = Math.max(this.seq, b.seq);
      }
    }
  }

  private push(event: HarnessEvent): void {
    // shortcut: the buffer is a file and live deltas are never persisted, so remote agents get no live view; add an unbuffered channel if needed.
    if (event.type === "agent.live") return;
    const b: BufferedEvent = { seq: ++this.seq, jobId: this.currentJob, event };
    this.buffer.push(b);
    appendFileSync(this.bufferFile, JSON.stringify(b) + "\n");
    this.wake();
  }

  private wake(): void {
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /** Crash recovery: roll back unresolved engine tasks before declaring ready. */
  async recover(): Promise<void> {
    for (const p of this.o.projects) {
      const g = new GitAdapter(p.root);
      const refs = (await exec("git", ["for-each-ref", "--format=%(refname)", "refs/harness/checkpoints/"], { cwd: p.root, check: false })).stdout.split("\n").filter(Boolean);
      for (const ref of refs) {
        const [, , , run, task] = ref.split("/");
        const run_ = { runId: run!, base: "", targetBranch: "", targetSha: "", integrationRef: "", runBranch: "" };
        try {
          await p.editor?.perform("revert_unsaved", { run, task });
          const env: WorkEnv = { dir: p.root, base: "", kind: "main" };
          await g.restore(run_, task!, env);
          await p.editor?.perform("reload", { run, task });
          await g.dropCheckpoint(run_, task!);
          this.bus.emit({ type: "task.lost", run, task, data: { project: p.name, reason: "daemon restarted with an unresolved engine task; rolled back to its checkpoint" } });
        } catch (e) {
          this.bus.emit({ type: "error", run, task, data: { project: p.name, message: `recovery failed: ${(e as Error).message}` } });
        }
      }
    }
    this.ready = true;
    this.bus.emit({ type: "worker.ready", data: { machine: this.machine } });
  }

  async capabilities(): Promise<WorkerCapabilities> {
    const ver = async (bin: string) => (await exec(bin, ["--version"], { check: false }).catch(() => ({ code: 127, stdout: "" }))) as { code: number; stdout: string };
    const c = await ver(this.o.binaries?.claude ?? "claude");
    const a = await ver(this.o.binaries?.agy ?? "agy");
    return {
      machine: this.machine,
      os: platform(),
      clis: [
        { cli: "claude", available: c.code === 0, version: c.stdout.trim() || undefined },
        { cli: "agy", available: a.code === 0, version: a.stdout.trim() || undefined },
      ],
      engines: this.o.projects.filter((p) => p.editor?.attached).map(() => ({ engine: "unreal" as const })),
      openProjects: this.o.projects.map((p) => p.name),
    };
  }

  private project(name: string): DaemonProject {
    const p = this.o.projects.find((x) => x.name === name);
    if (!p) throw new HttpError(404, `unknown project ${name}`);
    return p;
  }

  async runTask(jobId: string, req: WireRunRequest): Promise<void> {
    const controller = new AbortController();
    this.jobs.set(jobId, { controller, cli: req.model.cli, role: req.role, task: req.ids.task, startedAt: new Date().toISOString(), jobId });
    let outcome: RunOutcome;
    try {
      this.currentJob = jobId;
      outcome = await this.runners[req.model.cli].run({ ...req, signal: controller.signal });
    } catch (e) {
      outcome = { status: "error", exitCode: null, error: (e as Error).message, turnUsage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, durationMs: 0, args: [] };
    } finally {
      this.currentJob = undefined;
      this.jobs.delete(jobId);
    }
    const d: JobDone = { jobId, outcome };
    this.done.push(d);
    appendFileSync(this.bufferFile, JSON.stringify({ done: d }) + "\n");
    this.wake();
  }

  cancel(jobId: string): boolean {
    const j = this.jobs.get(jobId);
    j?.controller.abort();
    return !!j; // idempotent: unknown/finished job is fine
  }

  ack(seq: number, doneJobs: string[] = []): void {
    this.buffer = this.buffer.filter((b) => b.seq > seq);
    this.done = this.done.filter((d) => !doneJobs.includes(d.jobId));
    // compact the durable buffer
    writeFileSync(this.bufferFile, [...this.buffer.map((b) => JSON.stringify(b)), ...this.done.map((d) => JSON.stringify({ done: d }))].join("\n") + (this.buffer.length || this.done.length ? "\n" : ""));
  }

  async events(after: number, waitMs: number): Promise<EventsResponse> {
    const pick = () => ({ events: this.buffer.filter((b) => b.seq > after), done: [...this.done], lastSeq: this.seq });
    let r = pick();
    if (!r.events.length && !r.done.length && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs);
        this.waiters.add(() => {
          clearTimeout(t);
          resolve();
        });
      });
      r = pick();
    }
    return r;
  }

  /** sync_main: clean + at the expected base SHA (fast-forward if needed), assets reloaded. */
  async syncMain(r: SyncMainRequest): Promise<{ ok: boolean; reason?: string }> {
    const p = this.project(r.project);
    if (this.lock && this.lock.project === r.project) return { ok: false, reason: `main checkout locked by ${this.lock.task}` };
    const g = new GitAdapter(p.root);
    const before = (await g.head()).sha;
    const res = await g.syncTo(r.sha);
    if (!res.ok) {
      this.bus.emit({ type: "vcs.action", data: { action: "sync_main", project: r.project, ok: false, reason: res.reason } });
      return { ok: false, reason: res.reason };
    }
    if (before !== r.sha && p.editor?.attached) {
      const files = await g.changedFiles(before, r.sha);
      await p.editor.perform("reload", { files });
    }
    this.bus.emit({ type: "vcs.action", data: { action: "sync_main", project: r.project, ok: true, from: before, to: r.sha } });
    return { ok: true };
  }

  /** Engine tasks on this machine: the local main-checkout lock is held until the orchestrator decides. */
  acquireLock(project: string, run: string, task: string): boolean {
    if (this.lock) return false;
    this.lock = { project, run, task };
    return true;
  }

  async releaseLock(r: ReleaseLockRequest): Promise<{ ok: boolean }> {
    if (!this.lock || this.lock.task !== r.task) return { ok: true }; // idempotent
    const p = this.project(r.project);
    const g = new GitAdapter(p.root);
    const run = { runId: r.run, base: "", targetBranch: "", targetSha: "", integrationRef: "", runBranch: "" };
    if (r.decision === "reject") {
      await p.editor?.perform("revert_unsaved", { run: r.run, task: r.task });
      await g.restore(run, r.task, { dir: p.root, base: "", kind: "main" });
      await p.editor?.perform("reload", { run: r.run, task: r.task });
    }
    await g.dropCheckpoint(run, r.task);
    this.bus.emit({ type: "lock.released", run: r.run, task: r.task, data: { lock: "main-checkout", decision: r.decision, machine: this.machine } });
    this.lock = undefined;
    return { ok: true };
  }

  status(): StatusResponse {
    return {
      machine: this.machine,
      ready: this.ready,
      jobs: [...this.jobs.values()].map(({ controller: _c, ...j }) => j),
      lock: this.lock,
      orchestrator: this.orchestrator?.id,
      bufferedEvents: this.buffer.length,
    };
  }

  // ---------------- HTTP
  private checkAuth(req: IncomingMessage): void {
    const h = req.headers.authorization ?? "";
    const got = Buffer.from(h.replace(/^Bearer\s+/i, ""));
    const want = Buffer.from(this.o.token);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, "bad token");
    if (req.headers[HEADERS.fleet] !== this.o.fleet) throw new HttpError(403, "wrong fleet");
    const orch = String(req.headers[HEADERS.orchestrator] ?? "");
    if (!orch) throw new HttpError(403, "missing orchestrator id");
    const now = Date.now();
    const lease = this.o.leaseMs ?? 120_000;
    if (this.orchestrator && this.orchestrator.id !== orch && now - this.orchestrator.lastSeen < lease) {
      throw new HttpError(409, `worker is leased to orchestrator ${this.orchestrator.id}`);
    }
    if (this.orchestrator?.id !== orch) this.bus.emit({ type: "worker.leased", data: { orchestrator: orch, previous: this.orchestrator?.id } });
    this.orchestrator = { id: orch, lastSeen: now };
  }

  listen(port: number, host = "127.0.0.1"): Promise<number> {
    this.server = createServer((req, res) => void this.handle(req, res));
    return new Promise((resolve) => this.server!.listen(port, host, () => resolve((this.server!.address() as { port: number }).port)));
  }

  close(): Promise<void> {
    for (const j of this.jobs.values()) j.controller.abort();
    this.wake();
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (this.o.verifyPeer && !(await this.o.verifyPeer(req.socket.remoteAddress))) throw new HttpError(403, "peer not allowed");
      this.checkAuth(req);
      const url = new URL(req.url ?? "/", "http://x");
      const body = req.method === "POST" ? await readJson(req) : {};
      switch (`${req.method} ${url.pathname}`) {
        case "GET /v1/capabilities":
          return send(200, await this.capabilities());
        case "GET /v1/status":
          return send(200, this.status());
        case "POST /v1/run_task": {
          if (!this.ready) throw new HttpError(503, "worker not ready (recovering)");
          const jobId = String(body.jobId ?? newId("job"));
          void this.runTask(jobId, body.request as WireRunRequest);
          return send(202, { jobId });
        }
        case "GET /v1/events":
          return send(200, await this.events(Number(url.searchParams.get("after") ?? 0), Math.min(30_000, Number(url.searchParams.get("wait") ?? 0))));
        case "POST /v1/ack":
          this.ack(Number(body.seq ?? 0), (body.done as string[]) ?? []);
          return send(200, { ok: true });
        case "POST /v1/cancel":
          return send(200, { ok: true, running: this.cancel(String(body.jobId)) });
        case "POST /v1/sync_main":
          return send(200, await this.syncMain(body as unknown as SyncMainRequest));
        case "POST /v1/acquire_lock":
          return send(200, { ok: this.acquireLock(String(body.project), String(body.run), String(body.task)) });
        case "POST /v1/release_lock":
          return send(200, await this.releaseLock(body as unknown as ReleaseLockRequest));
        default:
          if (req.method === "GET" && url.pathname.startsWith("/v1/blob/")) {
            const b = this.blobs.get(decodeURIComponent(url.pathname.slice(9)));
            if (!b) throw new HttpError(404, "no such blob");
            res.writeHead(200, { "content-type": "application/octet-stream" });
            return void res.end(b);
          }
          throw new HttpError(404, "not found");
      }
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 500;
      send(code, { error: (e as Error).message });
    }
  }
}

export class HttpError extends Error {
  constructor(
    readonly code: number,
    msg: string,
  ) {
    super(msg);
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) reject(new HttpError(413, "body too large"));
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new HttpError(400, "bad json"));
      }
    });
    req.on("error", reject);
  });
}

/** Tailscale identity check: only listed nodes (MagicDNS names) may talk to this daemon. */
export function tailscalePeerCheck(allowedNodes: string[]): (addr: string | undefined) => Promise<boolean> {
  return async (addr) => {
    if (!addr) return false;
    const ip = addr.replace(/^::ffff:/, "");
    const r = await exec("tailscale", ["whois", "--json", ip], { check: false }).catch(() => undefined);
    if (!r || r.code !== 0) return false;
    try {
      const w = JSON.parse(r.stdout) as { Node?: { Name?: string; ComputedName?: string } };
      const name = (w.Node?.ComputedName ?? w.Node?.Name ?? "").replace(/\.$/, "").split(".")[0];
      return !!name && allowedNodes.includes(name);
    } catch {
      return false;
    }
  };
}
