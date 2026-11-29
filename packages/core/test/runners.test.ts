import { describe, expect, it } from "vitest";
import { AgyRunner, BUILTIN_DEFAULTS, ClaudeRunner, DEFAULT_AGY_FLAVOR, EventBus, stripApiKeys, workerResultSchema, type HarnessEvent, type RunRequest } from "../src/index.js";
import { fakeClis, tmp } from "./helpers.js";

const model = BUILTIN_DEFAULTS.models[1]!; // sonnet@claude

function req(over: Partial<RunRequest> = {}): RunRequest {
  return {
    role: "worker", model, effort: "medium", cwd: tmp(), systemPrompt: "sys", prompt: 'do it. Your result\'s task_id must be "t1".',
    schema: workerResultSchema, tools: ["Read", "Edit"], allowedTools: ["Read", "Edit", "mcp__harness__run_preset"], disallowedTools: ["Bash"],
    mcpServers: {}, permissionMode: "acceptEdits", maxTurns: 5, ids: { run: "r", task: "t1", attempt: 1 }, dims: { tier: "strong" },
    wallMs: 20000, inactivityMs: 10000, graceMs: 500, env: { HARNESS_ROLE: "worker" }, ...over,
  };
}

const done = { task_id: "$TASK", status: "done", summary: "ok", files_changed: [], commands_run: [] };

describe("claude runner", () => {
  it("builds flags, parses stream-json, dedupes usage and emits events", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe((e) => events.push(e));
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-never-reach-the-child";
    const out = await new ClaudeRunner(bus, { binary: f.claude }).run(req());
    delete process.env.ANTHROPIC_API_KEY;
    expect(out.status).toBe("ok");
    expect(out.structured).toMatchObject({ task_id: "t1", status: "done" });
    const call = f.calls()[0]!;
    expect(call.env).toEqual([]); // API key stripped
    expect(call.argv).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--verbose", "--model", "sonnet", "--effort", "medium", "--strict-mcp-config", "--permission-mode", "acceptEdits", "--max-turns", "5"]));
    expect(call.argv[call.argv.indexOf("--tools") + 1]).toBe("Read,Edit");
    expect(call.argv[call.argv.indexOf("--disallowedTools") + 1]).toBe("Bash");
    expect(JSON.parse(call.argv[call.argv.indexOf("--json-schema") + 1]!)).toEqual(workerResultSchema);
    expect(call.prompt).toContain("do it");
    // two distinct messages counted once each
    const turns = events.filter((e) => e.type === "usage.turn");
    expect(turns).toHaveLength(2);
    expect(turns[1]!.data).toMatchObject({ tool: "Read", result_size: 18 });
    expect(out.turnUsage.input_tokens).toBe(200);
    expect(out.usage!.input_tokens).toBe(200);
    expect(events.some((e) => e.type === "usage.mismatch")).toBe(false);
    expect(events.find((e) => e.type === "tool.called")!.data.tool).toBe("Read");
    const spawned = events.find((e) => e.type === "cli.spawned")!;
    expect(spawned.data.stripped_env).toContain("ANTHROPIC_API_KEY");
  });

  it("classifies quota errors with retry-after", async () => {
    const f = fakeClis({ worker: [{ quota: "Claude usage limit reached. Resets in 30 minutes." }] });
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req());
    expect(out.status).toBe("quota");
    expect(out.retryAfterS).toBe(1800);
  });

  it("reports no_result when structured output is missing", async () => {
    const f = fakeClis({ worker: [{ noResult: true }] });
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req());
    expect(out.status).toBe("no_result");
    expect(out.sessionId).toMatch(/^sess-/);
  });

  it("kills a hung CLI via the inactivity watchdog (process group)", async () => {
    const f = fakeClis({ worker: [{ hang: true }] });
    const t = Date.now();
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req({ inactivityMs: 400, graceMs: 200 }));
    expect(out.status).toBe("timeout");
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it("refuses when the CLI reports an API key source", async () => {
    const f = fakeClis({ worker: [{ apiKeySource: "user", sleepMs: 2000, structured: done }] });
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req());
    expect(out.status).toBe("unsafe");
  });

  it("supports cancel", async () => {
    const f = fakeClis({ worker: [{ hang: true }] });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req({ signal: ac.signal }));
    expect(out.status).toBe("cancelled");
  });

  it("refuses role env that sets an API key", async () => {
    const f = fakeClis({});
    await expect(new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req({ env: { GEMINI_API_KEY: "x" } }))).rejects.toThrow(/subscription/);
  });
});

describe("agy runner", () => {
  it("injects the system prompt without touching project files and encodes effort as a suffix", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;
    const cwd = tmp();
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }, { ...DEFAULT_AGY_FLAVOR, mcpConfigFlag: "--mcp-config" }).run(
      req({ model: gem, effort: "xhigh", cwd, permissionMode: "bypassPermissions", mcpServers: { harness: { command: "node" } }, env: { HARNESS_ROLE: "worker" } }),
    );
    expect(out.status).toBe("ok");
    const call = f.calls()[0]!;
    expect(call.cli).toBe("agy");
    expect(call.model).toBe("gemini-4-hydrogen-xhigh");
    expect(call.prompt).toContain("<harness_instructions>\nsys");
    expect(call.argv).toContain("--dangerously-skip-permissions");
    // generated per-run files are deleted on exit
    const { existsSync, readdirSync } = await import("node:fs");
    const runDir = `${cwd}/.harness/run`;
    expect(!existsSync(runDir) || readdirSync(runDir).length === 0).toBe(true);
  });

  it("can wrap in a pty via script(1)", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-carbon")!;
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }, { ...DEFAULT_AGY_FLAVOR, pty: "script" }).run(req({ model: gem }));
    expect(out.status).toBe("ok");
    expect(f.calls()[0]!.prompt).toContain("task_id must be");
  });
});

describe("env", () => {
  it("strips API-key variables", () => {
    const { env, removed } = stripApiKeys({ ANTHROPIC_API_KEY: "a", GOOGLE_API_KEY: "b", MY_GEMINI_AUTH_TOKEN: "c", PATH: "/bin", GITHUB_TOKEN: "x" });
    expect(removed.sort()).toEqual(["ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "MY_GEMINI_AUTH_TOKEN"]);
    expect(env).toEqual({ PATH: "/bin", GITHUB_TOKEN: "x" });
  });
});
