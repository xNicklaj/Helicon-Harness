import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_DEFAULTS, EventBus, GitAdapter, workerResultSchema, type HarnessEvent, type RunRequest } from "@helicon/core";
import { WorkerClient, WorkerDaemon } from "../src/index.js";
// reuse the core test fixtures
import { fakeClis, makeRepo } from "../../core/test/helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "hh-d-"));
const done = { task_id: "$TASK", status: "done", summary: "ok", files_changed: [], commands_run: [] };

function req(cwd: string, over: Partial<RunRequest> = {}): RunRequest {
  return {
    role: "worker", model: BUILTIN_DEFAULTS.models[1]!, effort: "medium", cwd, systemPrompt: "", prompt: 'task_id must be "t9"', schema: workerResultSchema,
    tools: ["Read"], allowedTools: ["Read"], disallowedTools: ["Bash"], mcpServers: {}, ids: { run: "r1", task: "t9", attempt: 1 }, dims: {},
    wallMs: 20000, inactivityMs: 10000, graceMs: 200, env: { HARNESS_ROLE: "worker" }, ...over,
  };
}

async function start(scenario: Record<string, unknown>, projects: Array<{ name: string; root: string }> = [], stateDir = tmp()) {
  const f = fakeClis(scenario);
  const d = new WorkerDaemon({ fleet: "fleet1", token: "secret-token-123", stateDir, projects, binaries: { claude: f.claude, agy: f.agy }, leaseMs: 60_000 });
  await d.recover();
  const port = await d.listen(0);
  return { d, f, url: `http://127.0.0.1:${port}`, stateDir };
}

describe("worker daemon", () => {
  it("rejects bad tokens, wrong fleets and a second orchestrator while leased", async () => {
    const { d, url } = await start({});
    const bus = new EventBus();
    await expect(new WorkerClient({ url, token: "nope-nope-nope-n", fleet: "fleet1", orchestratorId: "o1" }, bus).status()).rejects.toThrow(/401/);
    await expect(new WorkerClient({ url, token: "secret-token-123", fleet: "other", orchestratorId: "o1" }, bus).status()).rejects.toThrow(/403/);
    expect((await new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, bus).status()).ready).toBe(true);
    await expect(new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o2" }, bus).status()).rejects.toThrow(/409/);
    await d.close();
  });

  it("runs a CLI task remotely and replays its events on the orchestrator bus", async () => {
    const { d, url } = await start({ worker: [{ structured: done }] });
    const bus = new EventBus();
    const seen: HarnessEvent[] = [];
    bus.subscribe((e) => seen.push(e));
    const c = new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, bus);
    const out = await c.run(req(tmp()));
    expect(out.status).toBe("ok");
    expect(out.structured).toMatchObject({ task_id: "t9" });
    expect(seen.map((e) => e.type)).toEqual(expect.arrayContaining(["cli.spawned", "usage.turn", "usage.recorded", "cli.exited"]));
    expect(seen[0]!.machine).toBe(d.machine);
    expect((await c.status()).bufferedEvents).toBe(0); // acked
    c.stop();
    await d.close();
  });

  it("cancels a remote run (idempotent)", async () => {
    const { d, url } = await start({ worker: [{ hang: true }] });
    const c = new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, new EventBus());
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const out = await c.run(req(tmp(), { signal: ac.signal }));
    expect(out.status).toBe("cancelled");
    c.stop();
    await d.close();
  });

  it("keeps unacknowledged events durable across a daemon restart", async () => {
    const stateDir = tmp();
    const { d, url } = await start({ worker: [{ structured: done }] }, [], stateDir);
    const c = new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, new EventBus());
    await c.call("POST", "/v1/run_task", { jobId: "job_x", request: { ...req(tmp()), signal: undefined } });
    // wait for completion without acking
    for (let i = 0; i < 100 && !readFileSync(join(stateDir, "event-buffer.jsonl"), "utf8").includes('"done"'); i++) await new Promise((r) => setTimeout(r, 50));
    await d.close();
    const again = await start({}, [], stateDir);
    const c2 = new WorkerClient({ url: again.url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, new EventBus());
    const ev = await c2.call<{ events: unknown[]; done: Array<{ jobId: string }> }>("GET", "/v1/events?after=0");
    expect(ev.events.length).toBeGreaterThan(3);
    expect(ev.done.map((x) => x.jobId)).toContain("job_x");
    await again.d.close();
  });

  it("rolls back an unresolved engine task on startup before declaring ready", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const g = new GitAdapter(repo);
    const run = await g.createRun("run_z");
    const env = await g.enterMain(run);
    await g.checkpoint(run, "e1", env);
    writeFileSync(join(repo, "a.txt"), "half-done\n");
    writeFileSync(join(repo, "new.txt"), "x");
    const { d, url } = await start({}, [{ name: "p", root: repo }]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    expect(execFileSync("git", ["for-each-ref", "refs/harness/checkpoints/"], { cwd: repo, encoding: "utf8" })).toBe("");
    const ev = await new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, new EventBus()).call<{ events: Array<{ event: HarnessEvent }> }>("GET", "/v1/events?after=0");
    expect(ev.events.some((e) => e.event.type === "task.lost" && e.event.task === "e1")).toBe(true);
    await d.close();
  });

  it("sync_main refuses a dirty checkout and fast-forwards a clean one", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "b\n");
    execFileSync("git", ["commit", "-qam", "b"], { cwd: repo });
    const target = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
    const { d, url } = await start({}, [{ name: "p", root: repo }]);
    const c = new WorkerClient({ url, token: "secret-token-123", fleet: "fleet1", orchestratorId: "o1" }, new EventBus());
    writeFileSync(join(repo, "dirty.txt"), "x");
    expect((await c.syncMain({ project: "p", sha: target })).ok).toBe(false);
    execFileSync("rm", [join(repo, "dirty.txt")]);
    expect(await c.syncMain({ project: "p", sha: target })).toEqual({ ok: true });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("b\n");
    await d.close();
  });
});
