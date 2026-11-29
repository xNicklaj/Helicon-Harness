import { describe, expect, it } from "vitest";
import { AgyRunner, BUILTIN_DEFAULTS, ClaudeRunner, createHarness, DEFAULT_AGY_FLAVOR, EventBus, StreamAccumulator, stripApiKeys, workerResultSchema, type HarnessEvent, type RunRequest } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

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

  it("takes totals from modelUsage, and only a resumed run's share of them", async () => {
    const m = (inputTokens: number, outputTokens: number) => ({ haiku: { inputTokens, outputTokens } });
    const f = fakeClis({ worker: [{ structured: done, modelUsage: m(500, 90), cost: 0.03 }, { structured: done, modelUsage: m(800, 100), cost: 0.05 }] });
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const runner = new ClaudeRunner(bus, { binary: f.claude });
    const first = await runner.run(req());
    expect(first.usage).toMatchObject({ input_tokens: 500, output_tokens: 90, cost_equiv: 0.03 });
    const second = await runner.run(req({ resumeSessionId: first.sessionId }));
    expect(second.usage).toMatchObject({ input_tokens: 300, output_tokens: 10 });
    expect(second.usage!.cost_equiv).toBeCloseTo(0.02);
    expect(events.some((e) => e.type === "usage.mismatch")).toBe(false);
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
  it("injects the system prompt without touching project files and passes effort as a flag", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;
    const cwd = tmp();
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }, { ...DEFAULT_AGY_FLAVOR, mcpConfigFlag: "--mcp-config" }).run(
      req({ model: gem, effort: "xhigh", cwd, permissionMode: "bypassPermissions", mcpServers: { harness: { command: "node" } }, env: { HARNESS_ROLE: "worker" } }),
    );
    expect(out.status).toBe("ok");
    const call = f.calls()[0]!;
    expect(call.cli).toBe("agy");
    expect(call.model).toBe("gemini-4-hydrogen");
    expect(call.argv[call.argv.indexOf("--effort") + 1]).toBe("xhigh");
    expect(call.argv).not.toContain("--print"); // it would swallow the next flag as the prompt
    expect(call.prompt).toContain("<harness_instructions>\nsys");
    expect(call.argv).toContain("--dangerously-skip-permissions");
    // generated per-run files are deleted on exit
    const { existsSync, readdirSync } = await import("node:fs");
    const runDir = `${cwd}/.harness/run`;
    expect(!existsSync(runDir) || readdirSync(runDir).length === 0).toBe(true);
  });

  it("reports error, with the message once, when agy fails before it has a conversation", async () => {
    const msg = "failed to start conversation: backend returned an empty conversation id";
    const f = fakeClis({ worker: [{ cliError: msg }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }).run(req({ model: gem }));
    expect(out.status).toBe("error");
    expect(out.sessionId).toBeUndefined();
    expect(out.error).toBe(msg);
  });

  it("reports error for a Claude-shaped error result without a session id", async () => {
    const f = fakeClis({ worker: [{ cliError: "boom" }] });
    const out = await new ClaudeRunner(new EventBus(), { binary: f.claude }).run(req());
    expect(out.status).toBe("error");
    expect(out.sessionId).toBeUndefined();
    expect(out.error).toBe("boom");
  });

  it("RoleInvoker returns infra, not invalid, for a CLI error with no session", async () => {
    const msg = "failed to start conversation: backend returned an empty conversation id";
    const f = fakeClis({ router: [{ cliError: msg }] });
    const h = createHarness({ projectRoot: makeRepo({ "README.md": "x\n" }), home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
    const r = await h.orchestrator.invoker.invoke({ role: "router", schema: "route", prompt: "hi", cwd: tmp(), envKind: "throwaway", ids: {} });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("infra");
      expect(r.error).toBe(msg);
    }
    expect(f.calls()).toHaveLength(1); // no session to resume, so no retry inside invoke
    h.close();
  });

  it.runIf(process.platform !== "win32")("can wrap in a pty via script(1)", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-carbon")!;
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }, { ...DEFAULT_AGY_FLAVOR, pty: "script" }).run(req({ model: gem }));
    expect(out.status).toBe("ok");
    expect(f.calls()[0]!.prompt).toContain("task_id must be");
  });
});

describe("claude partial messages", () => {
  it("counts each message once with its final usage, and an unfinished one on flush", () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const acc = new StreamAccumulator(bus, { run: "r" }, { cli: "claude" }, "agent:worker");
    const usage = { input_tokens: 2, output_tokens: 8, cache_read_input_tokens: 5 };
    const part = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null });
    for (const e of [
      part({ type: "message_start", message: { id: "m1", usage } }),
      { type: "assistant", message: { id: "m1", usage, content: [] } },
      part({ type: "content_block_delta" }),
      part({ type: "message_delta", usage: { ...usage, output_tokens: 120 } }),
      { type: "assistant", message: { id: "s1", usage, content: [] }, parent_tool_use_id: "tu_1" },
      part({ type: "message_start", message: { id: "m2", usage } }),
    ]) acc.handleLine(JSON.stringify(e));
    expect(acc.turnUsage).toMatchObject({ input_tokens: 4, output_tokens: 128 });
    acc.flush();
    expect(acc.turnUsage).toMatchObject({ input_tokens: 6, output_tokens: 136, cache_read_tokens: 15 });
    expect(acc.mainUsage).toMatchObject({ input_tokens: 4, output_tokens: 128 });
    expect(events.filter((e) => e.type === "usage.turn")).toHaveLength(3);
    expect(events.filter((e) => e.type === "cli.event")).toHaveLength(2);
    expect(acc.transcript).toHaveLength(2);
  });
});

describe("agy stream", () => {
  it("parses nested events and counts only this run's usage on resume", () => {
    const bus = new EventBus();
    const events: HarnessEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const acc = new StreamAccumulator(bus, { run: "r" }, { cli: "agy" }, "agent:worker");
    const step = (s: object) => ({ event: "step_update", step_update: { conversation_id: "c1", ...s } });
    for (const e of [
      { event: "init", conversation_id: "c1", init: { model: "gemini-4-hydrogen" } },
      step({ step_index: 5, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "a" } } }),
      step({ step_index: 5, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "a" }, output: "abc" } }),
      step({ step_index: 6, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 7 } }),
      { event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "ok", structured_output: { answer: "pong" }, usage: { input_tokens: 999, output_tokens: 99 } } },
    ]) acc.handleLine(JSON.stringify(e));
    expect(acc.sessionId).toBe("c1");
    expect(acc.initEvent?.model).toBe("gemini-4-hydrogen");
    expect(acc.structuredFromText()).toEqual({ answer: "pong" });
    expect(acc.finalText).toBe("ok");
    expect(acc.resultEvent?.is_error).toBe(false);
    expect(acc.resultUsage()).toBeUndefined();
    expect(acc.turnUsage).toMatchObject({ input_tokens: 10, output_tokens: 2, cache_read_tokens: 7 });
    expect(events.filter((e) => e.type === "tool.called")).toHaveLength(1);
    expect(events.find((e) => e.type === "usage.turn")!.data).toMatchObject({ tool: "read_file", result_size: 3 });
  });
});

describe("env", () => {
  it("strips API-key variables", () => {
    const { env, removed } = stripApiKeys({ ANTHROPIC_API_KEY: "a", GOOGLE_API_KEY: "b", MY_GEMINI_AUTH_TOKEN: "c", PATH: "/bin", GITHUB_TOKEN: "x" });
    expect(removed.sort()).toEqual(["ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "MY_GEMINI_AUTH_TOKEN"]);
    expect(env).toEqual({ PATH: "/bin", GITHUB_TOKEN: "x" });
  });
});
