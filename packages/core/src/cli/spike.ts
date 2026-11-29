import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../util/exec.js";
import { stripApiKeys } from "../runners/env.js";
import { runManaged } from "../runners/process.js";
import { harnessMcpEntry } from "../mcp/harness-mcp.js";
import { colors } from "./format.js";

/**
 * Spike #0 (§10): probes both CLIs on this machine and writes a report.
 * Makes a few tiny real model calls on your subscriptions (fast tier only).
 */
const CLAUDE_FLAGS = ["--print", "--output-format", "--input-format", "--json-schema", "--model", "--effort", "--append-system-prompt", "--tools", "--allowedTools", "--disallowedTools", "--mcp-config", "--strict-mcp-config", "--permission-mode", "--settings", "--setting-sources", "--resume", "--verbose", "--include-partial-messages"];
const AGY_FLAGS = ["--print", "--output-format", "--model", "--effort", "--conversation", "--dangerously-skip-permissions", "--json-schema", "--settings", "--rules", "--mcp-config"];

type Probe = { name: string; ok: boolean | null; detail: string };

async function tryExec(bin: string, args: string[], cwd?: string) {
  return exec(bin, args, { cwd, env: stripApiKeys(process.env).env, check: false }).catch((e) => ({ code: 127, stdout: "", stderr: String(e) }));
}

async function headless(bin: string, args: string[], cwd: string, stdin: string, timeoutMs = 180_000) {
  const lines: string[] = [];
  const r = await runManaged({ cmd: bin, args, cwd, env: stripApiKeys(process.env).env, stdin, wallMs: timeoutMs, inactivityMs: 120_000, graceMs: 3000, onStdoutLine: (l) => lines.push(l) });
  const events = lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, any>];
    } catch {
      return [];
    }
  });
  return { r, lines, events };
}

export async function runSpike(o: { claude: string; agy: string; out?: string }): Promise<number> {
  const probes: Probe[] = [];
  const add = (name: string, ok: boolean | null, detail: string) => {
    probes.push({ name, ok, detail });
    console.log(`${ok === true ? colors.green("✓") : ok === false ? colors.red("✗") : colors.yellow("?")} ${name}: ${detail}`);
  };
  const repo = mkdtempSync(join(tmpdir(), "harness-spike-"));
  await exec("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "spike\n");
  await exec("git", ["add", "-A"], { cwd: repo });
  await exec("git", ["-c", "user.name=spike", "-c", "user.email=spike@localhost", "commit", "-qm", "init"], { cwd: repo });
  const wt = `${repo}-wt`;
  await exec("git", ["worktree", "add", "-q", "--detach", wt], { cwd: repo });
  const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } }, additionalProperties: false };
  const removed = stripApiKeys(process.env).removed;
  add("api-key env stripped", true, removed.length ? `removed ${removed.join(", ")}` : "none present");

  // ---- Claude Code
  const v = await tryExec(o.claude, ["--version"]);
  add("claude installed", v.code === 0, v.stdout.trim() || v.stderr.trim());
  if (v.code === 0) {
    const help = (await tryExec(o.claude, ["--help"])).stdout;
    const missing = CLAUDE_FLAGS.filter((f) => !help.includes(f));
    add("claude flags in --help", missing.length === 0, missing.length ? `missing: ${missing.join(" ")}` : "all present");
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", "haiku", "--tools", "", "--json-schema", JSON.stringify(schema), "--strict-mcp-config",
      "--mcp-config", JSON.stringify({ mcpServers: { harness: { command: process.execPath, args: [harnessMcpEntry()], env: { HARNESS_MCP_SPEC: JSON.stringify({ presets: { echo: { run: "echo hi" } }, cwd: wt }) } } } }), "--max-turns", "3"];
    const h = await headless(o.claude, args, wt, "Reply with answer = 'pong'. Do not use tools.");
    const init = h.events.find((e) => e.type === "system" && e.subtype === "init");
    const result = h.events.find((e) => e.type === "result");
    add("claude headless without TTY", !!result, `exit ${h.r.code}${h.r.killedBy ? " killed by " + h.r.killedBy : ""}, ${h.lines.length} lines`);
    add("claude subscription auth (apiKeySource)", init ? init.apiKeySource === "none" : null, `apiKeySource=${init?.apiKeySource}; confirm in your account usage page that this counted against the subscription`);
    add("claude structured_output", result?.structured_output?.answer !== undefined, JSON.stringify(result?.structured_output ?? null));
    add("claude result usage fields", !!result?.usage, Object.keys(result?.usage ?? {}).join(", "));
    const asst = h.events.filter((e) => e.type === "assistant");
    add("claude per-message usage", asst.some((e) => e.message?.usage), `${asst.length} assistant events, ids: ${[...new Set(asst.map((e) => e.message?.id))].length} unique`);
    add("claude mcp-config + harness-mcp", init ? JSON.stringify(init.mcp_servers ?? []).includes("harness") : null, JSON.stringify(init?.mcp_servers ?? null));
    add("claude --max-turns accepted", h.r.code === 0, h.r.code === 0 ? "yes" : h.r.stderr.slice(0, 200));
    if (result?.session_id) {
      const r2 = await headless(o.claude, ["-p", "--output-format", "stream-json", "--verbose", "--model", "haiku", "--tools", "", "--json-schema", JSON.stringify(schema), "--resume", result.session_id], wt, "Return the same answer again.");
      const res2 = r2.events.find((e) => e.type === "result");
      add("claude --resume", !!res2?.structured_output, `session ${result.session_id}`);
    }
  }

  // ---- Antigravity
  const av = await tryExec(o.agy, ["--version"]);
  add("agy installed", av.code === 0, av.stdout.trim() || av.stderr.trim());
  if (av.code === 0) {
    const h0 = await tryExec(o.agy, ["--help"]);
    const help = h0.stdout + h0.stderr;
    add("agy flags in --help", null, AGY_FLAGS.map((f) => `${f}:${help.includes(f) ? "yes" : "no"}`).join(" "));
    const models = await tryExec(o.agy, ["models"]);
    add("agy models (record exact ids!)", models.code === 0, models.stdout.trim().split("\n").slice(0, 30).join(" | "));
    const h = await headless(o.agy, ["--output-format", "stream-json"], wt, "Reply with the single word pong.", 120_000);
    add("agy headless without TTY", h.lines.length > 0 && !h.r.killedBy, `exit ${h.r.code}${h.r.killedBy ? " killed by " + h.r.killedBy : ""}, ${h.lines.length} lines ${h.lines.length ? "" : ` ${h.r.stderr.slice(0, 300)} (exit 0 with 0 lines = dropped-stdout bug → set pty: script)`}`);
    add("agy stream-json parses", h.events.length > 0, h.events.slice(0, 5).map((e) => e.event ?? e.type ?? Object.keys(e).join("/")).join(", "));
    add("agy usage reporting", h.events.some((e) => e.result?.usage) ? true : null, JSON.stringify(h.events.find((e) => e.result)?.result?.usage ?? null));
    if (!h.lines.length) {
      const p = await headless("script", ["-q", "-e", "-f", "-c", `${o.agy} --output-format stream-json --print='Reply with pong.' </dev/null`, "/dev/null"], wt, "", 120_000);
      add("agy via script(1) pty", p.lines.length > 0, `${p.lines.length} lines`);
    }
    add("agy rules from a separate file", null, "manual: check docs/flags for a rules path; harness default is prompt_prefix (never touches AGENTS.md)");
  }
  add("first-run trust prompt in fresh worktree", null, "if a headless run above was killed by inactivity, a trust prompt is the likely cause");
  add("unreal-mcp / unity-mcp reconnects", null, "manual: run two sequential CLI tasks against the open editor");
  add("Diversion", null, "manual: see docs/spike-0.md §Diversion");

  const report = { date: new Date().toISOString(), platform: process.platform, probes };
  const out = o.out ?? join(process.cwd(), "spike-0-report.json");
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\nreport written to ${out}`);
  await exec("git", ["worktree", "remove", "--force", wt], { cwd: repo, check: false });
  return probes.some((p) => p.ok === false) ? 1 : 0;
}
