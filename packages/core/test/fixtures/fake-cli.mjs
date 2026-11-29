#!/usr/bin/env node
// Fake `claude` / `agy` for tests. Emits Claude-style stream-json driven by a scenario file.
//   FAKE_CLI=claude|agy, FAKE_SCENARIO=<json file>, FAKE_STATE=<dir>, FAKE_LOG=<jsonl file>
// Scenario: { "<role>": [response, ...] } consumed in order per role ("<role>@<cli>" first if present).
// Response: { structured, writes: {path: content}, deletes: [path], quota: "text", exit, sleepMs,
//             noResult, text, usage, modelUsage, cost, apiKeySource, hang,
//             lines: [obj] printed verbatim after init (partial deltas, agy steps),
//             cliError: "<text>" }   cliError: only an error result (no init, no session id), then exit 1
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync, openSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";

const cli = process.env.FAKE_CLI ?? "claude";
const role = process.env.HARNESS_ROLE ?? "unknown";
const argv = process.argv.slice(2);
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch {}
if (!stdin.trim() && argv.length) stdin = argv[argv.length - 1];
const state = process.env.FAKE_STATE;
const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));

function lock(fn) {
  const l = join(state, ".lock");
  for (let i = 0; i < 2000; i++) {
    try {
      closeSync(openSync(l, "wx"));
      try { return fn(); } finally { rmSync(l, { force: true }); }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const t = Date.now(); while (Date.now() - t < 5) {}
    }
  }
  throw new Error("lock timeout");
}

const arg = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const resume = arg("--resume") ?? arg("--conversation");
const model = arg("--model");
const keys = [`${role}@${cli}`, role, "default"];
const CONTROL = ["structured", "writes", "deletes", "quota", "exit", "sleepMs", "noResult", "text", "usage", "modelUsage", "cost", "apiKeySource", "hang", "cliError", "lines"];
const raw = lock(() => {
  for (const k of keys) {
    const list = scenario[k];
    if (!list) continue;
    const f = join(state, `${k}.count`);
    const n = existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
    writeFileSync(f, String(n + 1));
    return Array.isArray(list) ? (list[Math.min(n, list.length - 1)] ?? {}) : list;
  }
  return {};
});

const resp = Object.keys(raw).some((k) => CONTROL.includes(k)) ? raw : { structured: raw };
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli, role, model, argv, cwd: process.cwd(), resume, prompt: stdin.slice(0, 4000), env: Object.keys(process.env).filter((k) => /API_KEY|AUTH_TOKEN/.test(k)) }) + "\n");

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (resp.cliError) {
  // agy nests its payload under the event name (see fromAgy in runners/stream.ts); Claude's result is flat.
  out(cli === "agy"
    ? { event: "result", result: { status: "ERROR", error: resp.cliError } }
    : { type: "result", subtype: "error_during_execution", is_error: true, result: resp.cliError });
  process.exit(1);
}
const session = resume ?? `sess-${role}-${Math.random().toString(16).slice(2, 8)}`;
out({ type: "system", subtype: "init", session_id: session, model, apiKeySource: resp.apiKeySource ?? "none", tools: [] });

for (const o of resp.lines ?? []) out(o);

if (resp.hang) { setInterval(() => {}, 1000); await new Promise(() => {}); }
if (resp.sleepMs) await new Promise((r) => setTimeout(r, resp.sleepMs));

for (const [p, content] of Object.entries(resp.writes ?? {})) {
  mkdirSync(dirname(join(process.cwd(), p)), { recursive: true });
  writeFileSync(join(process.cwd(), p), content);
}
for (const p of resp.deletes ?? []) rmSync(join(process.cwd(), p), { force: true });

const usage = resp.usage ?? { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 50 };
out({ type: "assistant", message: { id: "msg_1", model, content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "x" } }], usage }, parent_tool_use_id: null, session_id: session });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file contents here" }] }, session_id: session });
out({ type: "assistant", message: { id: "msg_2", model, content: [{ type: "text", text: resp.text ?? "done" }], usage }, parent_tool_use_id: null, session_id: session });
// duplicated message id (stream repeats usage per block): must be counted once
out({ type: "assistant", message: { id: "msg_2", model, content: [{ type: "text", text: "more" }], usage }, parent_tool_use_id: null, session_id: session });

if (resp.quota) {
  out({ type: "result", subtype: "error_during_execution", is_error: true, result: resp.quota, session_id: session });
  process.exit(1);
}
const taskId = (stdin.match(/task_id must be "([^"]+)"/) ?? [])[1] ?? "unknown";
let structured = resp.noResult ? undefined : JSON.parse(JSON.stringify(resp.structured ?? {}).replaceAll("$TASK", taskId));
const total = { input_tokens: usage.input_tokens * 2, output_tokens: usage.output_tokens * 2, cache_read_input_tokens: (usage.cache_read_input_tokens ?? 0) * 2, cache_creation_input_tokens: 0 };
out({ type: "result", subtype: "success", is_error: false, result: resp.text ?? "done", session_id: session, num_turns: 2, duration_ms: 5, total_cost_usd: resp.cost ?? 0.01, usage: total, modelUsage: resp.modelUsage, ...(structured !== undefined ? { structured_output: structured } : {}) });
process.exit(resp.exit ?? 0);
