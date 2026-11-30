import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agyMcpServers, AgyRunner, parseClaudeMcpList, queryMcpServers, BUILTIN_DEFAULTS, ClaudeRunner, createHarness, DEFAULT_AGY_FLAVOR, EventBus, HistoryRecorder, StreamAccumulator, stripApiKeys, workerResultSchema, type HarnessEvent, type RunRequest } from "../src/index.js";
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
    // the user's own MCP servers load only when the run selected some
    expect(new ClaudeRunner(bus, { binary: f.claude }).buildArgs(req({ userMcp: true }))).not.toContain("--strict-mcp-config");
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

describe("user MCP servers", () => {
  it("lists the connected Claude servers and agy's enabled ones", async () => {
    const list = "Checking MCP server health\u2026\n\nclaude.ai Trello: https://x/v1 - \u2714 Connected\nplugin:design:slack: https://y (HTTP) - ! Needs authentication\nplugin:design:gmail:  (HTTP) - - Not configured\nlocal tool: C:\\a b\\t.exe mcp - \u2714 Connected\n";
    expect(parseClaudeMcpList(list)).toEqual(["claude.ai Trello", "local tool"]);
    const home = tmp();
    const root = `${home}/.gemini/config`;
    mkdirSync(`${root}/plugins/on`, { recursive: true });
    mkdirSync(`${root}/plugins/off`, { recursive: true });
    writeFileSync(`${root}/mcp_config.json`, JSON.stringify({ mcpServers: { a: {}, b: { disabled: true } } }));
    writeFileSync(`${root}/plugins/on/mcp_config.json`, JSON.stringify({ mcpServers: { c: {} } }));
    writeFileSync(`${root}/plugins/off/mcp_config.json`, JSON.stringify({ mcpServers: { d: {} } }));
    writeFileSync(`${root}/config.json`, JSON.stringify({ plugins: { off: { enabled: false } } }));
    expect(agyMcpServers(home)).toEqual(["a", "on_c"]);
    expect(await queryMcpServers(home, { claude: "no-such-binary" }, home)).toEqual([{ name: "a", clis: ["agy"] }, { name: "on_c", clis: ["agy"] }]);
  });
});

describe("agy runner", () => {
  it("injects the system prompt without touching project files and passes effort as a flag", async () => {
    const f = fakeClis({ worker: [{ structured: done }] });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;
    const cwd = tmp();
    const out = await new AgyRunner(new EventBus(), { binary: f.agy }).run(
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
    const { readdirSync } = await import("node:fs");
    const runDir = `${cwd}/.harness/run`;
    expect(!existsSync(runDir) || readdirSync(runDir).length === 0).toBe(true);
    expect(existsSync(`${cwd}/.agents`)).toBe(false);
  });

  it("hands MCP servers to agy as a workspace plugin and removes only what it created", () => {
    const cwd = tmp();
    mkdirSync(`${cwd}/.agents/skills`, { recursive: true });
    const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;
    const runner = new AgyRunner(new EventBus(), { binary: "agy" });
    const inv = runner["build"](req({ model: gem, cwd, mcpServers: { harness: { command: "node" } } }));
    const plugin = `${cwd}/.agents/plugins/helicon-worker`;
    expect(JSON.parse(readFileSync(`${plugin}/mcp_config.json`, "utf8"))).toEqual({ mcpServers: { harness: { command: "node" } } });
    inv.cleanup!();
    expect(existsSync(`${cwd}/.agents/plugins`)).toBe(false);
    expect(existsSync(`${cwd}/.agents/skills`)).toBe(true);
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
    // Context fill is per main-agent turn, not a running total, and the subagent's turn is left out.
    expect(events.filter((e) => e.data.kind === "context").map((e) => e.data.tokens)).toEqual([7, 7]);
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
    expect(events.filter((e) => e.data.kind === "context").map((e) => e.data.tokens)).toEqual([17]);
  });
});

describe("live events", () => {
  const run = async (cli: "claude" | "agy", lines: object[]) => {
    const f = fakeClis({ worker: [{ structured: done, lines }] });
    const bus = new EventBus();
    const live: Array<Record<string, unknown>> = [];
    bus.subscribe((e) => e.type === "agent.live" && live.push(e.data));
    const dir = tmp();
    const history = new HistoryRecorder(bus, dir, { index: false });
    const runner = cli === "claude" ? new ClaudeRunner(bus, { binary: f.claude, history: history.log }) : new AgyRunner(bus, { binary: f.agy, history: history.log });
    const out = await runner.run(req({ dims: { persona: "Calliope" } }));
    history.close();
    const entries = [...history.log.entries()];
    expect(out.status).toBe("ok");
    expect(entries.map((e) => e.type)).not.toContain("agent.live");
    expect(readFileSync(history.log.file, "utf8")).not.toContain("LIVE-ONLY");
    expect(new Set(live.map((d) => d.agent)).size).toBe(1);
    expect(live[0]).toMatchObject({ kind: "start", role: "worker", persona: "Calliope", model: "sonnet" });
    expect(live.at(-1)).toMatchObject({ kind: "end", status: "ok" });
    return { out, entries, steps: live.slice(1, -1).filter((d) => d.kind !== "context").map(({ agent: _, ...d }) => d), transcript: history.log.blobs.get(out.transcriptBlob!)!.toString() };
  };

  it("streams Claude's text, real thinking, tool calls and output without persisting or counting them", async () => {
    const part = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null });
    const delta = (index: number, d: object) => part({ type: "content_block_delta", index, delta: d });
    const { out, steps, transcript } = await run("claude", [
      part({ type: "message_start", message: { id: "m0", usage: {} } }),
      delta(0, { type: "thinking_delta", thinking: "" }),
      delta(0, { type: "signature_delta", signature: "LIVE-ONLY sig" }),
      delta(1, { type: "thinking_delta", thinking: "LIVE-ONLY thought" }),
      delta(2, { type: "text_delta", text: "LIVE-ONLY text" }),
      delta(3, { type: "input_json_delta", partial_json: "LIVE-ONLY json" }),
      part({ type: "message_delta", usage: { input_tokens: 1, output_tokens: 1 } }),
    ]);
    expect(steps).toEqual([
      { kind: "thinking", id: "m0:1", text: "LIVE-ONLY thought" },
      { kind: "text", id: "m0:2", text: "LIVE-ONLY text" },
      { kind: "tool", id: "tu_1", tool: "Read", arg: "x" },
      { kind: "output", id: "tu_1", text: "file contents here", error: false },
    ]);
    expect(transcript).not.toContain("stream_event");
    expect(out.turnUsage.input_tokens).toBe(201); // the partial message and the two full ones
  });

  it("streams agy's text and running tools", async () => {
    const step = (s: object) => ({ event: "step_update", step_update: s });
    const tool = { step_index: 5, step_type: "tool", tool_name: "run_command" };
    const parameters = { CommandLine: "npm test" };
    const { entries, steps } = await run("agy", [
      step({ step_index: 4, state: "ACTIVE", step_type: "agent_response", text_delta: "LIVE-ONLY a" }),
      step({ step_index: 4, state: "DONE", step_type: "agent_response", text_delta: "LIVE-ONLY b" }),
      step({ ...tool, state: "ACTIVE", tool_info: { parameters } }),
      step({ ...tool, state: "ERROR", tool_info: { parameters, error: { message: "y".repeat(5000) } } }),
    ]);
    expect(steps.slice(0, 5)).toEqual([
      { kind: "text", id: "step_4", text: "LIVE-ONLY a" },
      { kind: "text", id: "step_4", text: "LIVE-ONLY b" },
      { kind: "tool", id: "step_5", tool: "run_command", arg: "npm test" },
      { kind: "tool", id: "step_5", tool: "run_command", arg: "npm test" },
      { kind: "output", id: "step_5", text: `${"y".repeat(2000)}…`, error: true },
    ]);
    expect(entries.filter((e) => e.type === "tool.called" && e.data.tool === "run_command")).toHaveLength(1);
  });
});

describe("env", () => {
  it("strips API-key variables", () => {
    const { env, removed } = stripApiKeys({ ANTHROPIC_API_KEY: "a", GOOGLE_API_KEY: "b", MY_GEMINI_AUTH_TOKEN: "c", PATH: "/bin", GITHUB_TOKEN: "x" });
    expect(removed.sort()).toEqual(["ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "MY_GEMINI_AUTH_TOKEN"]);
    expect(env).toEqual({ PATH: "/bin", GITHUB_TOKEN: "x" });
  });
});
