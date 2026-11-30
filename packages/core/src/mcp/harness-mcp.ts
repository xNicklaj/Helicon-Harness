#!/usr/bin/env node
/**
 * harness-mcp: a small stdio MCP server launched per CLI run, scoped to that
 * run's task and role. It exposes only the presets allowed for the role.
 * Editor lifecycle actions are deliberately NOT exposed (they are harness hooks).
 *
 * Config comes from the HARNESS_MCP_SPEC env var (JSON, see McpSpec).
 * Every call is appended to `events_file` so the harness can persist it.
 */
import { appendFileSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runPreset, type Presets } from "../presets/presets.js";

export interface McpSpec {
  presets: Presets;
  cwd: string;
  builtins?: Record<string, string>;
  events_file?: string;
  run?: string;
  task?: string;
  attempt?: number;
  role?: string;
  progress?: boolean;
  /** Allow deleting files/directories strictly inside `cwd` (writable roles only). */
  allow_delete?: boolean;
}

export const HARNESS_MCP_PATH = fileURLToPath(import.meta.url);

/** Compiled entry point (maps src/*.ts to dist/*.js when running from sources, e.g. under tests). */
export function harnessMcpEntry(): string {
  // Bundlers (the VS Code extension) ship harness-mcp as its own file and point here.
  if (process.env.HELICON_HARNESS_MCP) return process.env.HELICON_HARNESS_MCP;
  return HARNESS_MCP_PATH.endsWith(".ts") ? HARNESS_MCP_PATH.replace(/([\\/])src([\\/])/, "$1dist$2").replace(/\.ts$/, ".js") : HARNESS_MCP_PATH;
}

type Json = Record<string, unknown>;

function normForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isInsideRoot(root: string, candidate: string): { ok: boolean; rel: string } {
  const rel = relative(normForCompare(root), normForCompare(candidate));
  const ok = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  return { ok, rel };
}

/** Deletes a file or tree strictly inside `rootDir` without ever following symlinks or junctions. */
export function deleteScopedPath(rootDir: string, targetPath: string, recursive = false): { deleted: string } {
  if (typeof targetPath !== "string" || !targetPath.trim()) throw new Error("path must be a non-empty string");
  const root = realpathSync(rootDir);
  const resolved = resolve(root, targetPath);
  const { ok, rel } = isInsideRoot(root, resolved);
  if (!ok) throw new Error(`refusing to delete "${targetPath}": path is outside the workspace (${root})`);
  const firstSeg = rel.split(/[\\/]/)[0]!;
  if (firstSeg === ".git") throw new Error(`refusing to delete "${targetPath}": .git is protected`);

  try {
    lstatSync(resolved);
  } catch {
    throw new Error(`path does not exist: ${targetPath}`);
  }
  const parentReal = realpathSync(dirname(resolved));
  if (normForCompare(parentReal) !== normForCompare(root) && !isInsideRoot(root, parentReal).ok) {
    throw new Error(`refusing to delete "${targetPath}": parent resolves outside the workspace`);
  }

  const removeNoFollow = (p: string): void => {
    const cur = lstatSync(p);
    if (cur.isSymbolicLink()) {
      try {
        unlinkSync(p);
      } catch {
        rmdirSync(p); // Windows directory junctions
      }
      return;
    }
    if (cur.isDirectory()) {
      const real = realpathSync(p);
      if (!isInsideRoot(root, real).ok) throw new Error(`refusing to traverse directory outside workspace: ${p}`);
      const entries = readdirSync(p);
      if (entries.length && !recursive) throw new Error(`directory is not empty (pass recursive: true to delete): ${targetPath}`);
      for (const name of entries) removeNoFollow(join(p, name));
      rmdirSync(p);
      return;
    }
    unlinkSync(p);
  };
  removeNoFollow(resolved);
  return { deleted: relative(root, resolved).replace(/\\/g, "/") };
}

export function toolList(spec: McpSpec): Json[] {
  const names = Object.keys(spec.presets);
  const tools: Json[] = [];
  if (names.length) {
    tools.push({
      name: "run_preset",
      description:
        "Run one of the project's named command presets (tests, lint, build, ...) in this task's environment. " +
        `Allowed presets: ${names.join(", ")}. Returns exit code and output.`,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", enum: names },
          params: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["name"],
      },
    });
  }
  if (spec.allow_delete) {
    tools.push({
      name: "delete_file",
      description:
        "Delete a file or directory strictly inside the current workspace directory. " +
        "Refuses paths outside the workspace, symlinks escaping the workspace, and .git. Pass recursive: true for non-empty directories.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          recursive: { type: "boolean" },
        },
        required: ["path"],
      },
    });
  }
  if (spec.progress !== false) {
    tools.push({
      name: "report_progress",
      description: "Report a short mid-run status line to the user interface.",
      inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    });
  }
  return tools;
}

export async function handle(spec: McpSpec, msg: Json, log: (e: Json) => void): Promise<Json | undefined> {
  const id = msg.id;
  const method = msg.method as string;
  const reply = (result: Json) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (id === undefined || id === null) return undefined; // notification
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: (msg.params as Json | undefined)?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "harness-mcp", version: "0.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: toolList(spec) });
    case "tools/call": {
      const p = (msg.params ?? {}) as { name?: string; arguments?: Json };
      const args = p.arguments ?? {};
      if (p.name === "report_progress" && spec.progress !== false) {
        log({ type: "progress", message: String(args.message ?? "").slice(0, 500) });
        return reply({ content: [{ type: "text", text: "ok" }] });
      }
      if (p.name === "delete_file") {
        if (!spec.allow_delete) {
          log({ type: "file.delete_denied", path: String(args.path ?? ""), error: "delete_file is not allowed for this role" });
          return reply({ isError: true, content: [{ type: "text", text: "delete_file is not allowed for this role" }] });
        }
        const target = String(args.path ?? "");
        const recursive = Boolean(args.recursive);
        try {
          const { deleted } = deleteScopedPath(spec.cwd, target, recursive);
          log({ type: "file.deleted", path: deleted, recursive });
          return reply({ isError: false, content: [{ type: "text", text: `deleted ${deleted}` }] });
        } catch (e) {
          log({ type: "file.delete_denied", path: target, error: (e as Error).message });
          return reply({ isError: true, content: [{ type: "text", text: (e as Error).message }] });
        }
      }
      if (p.name !== "run_preset") return fail(-32602, `unknown tool ${p.name}`);
      const name = String(args.name ?? "");
      const preset = spec.presets[name];
      if (!preset) {
        log({ type: "preset.denied", preset: name });
        return reply({ isError: true, content: [{ type: "text", text: `preset "${name}" is not allowed for this role` }] });
      }
      try {
        const started_at = new Date().toISOString();
        const r = await runPreset(name, preset, (args.params ?? {}) as Json, { cwd: spec.cwd, builtins: spec.builtins });
        log({ type: "preset.ran", preset: name, started_at, params: args.params ?? {}, exit_code: r.exit_code, duration_ms: r.duration_ms, output: r.output.slice(-20000), timed_out: r.timed_out });
        const text = `exit_code: ${r.exit_code}${r.timed_out ? " (timed out)" : ""}\n${r.output.slice(-30000)}`;
        return reply({ isError: r.exit_code !== 0, content: [{ type: "text", text }] });
      } catch (e) {
        log({ type: "preset.denied", preset: name, error: (e as Error).message });
        return reply({ isError: true, content: [{ type: "text", text: (e as Error).message }] });
      }
    }
    default:
      return fail(-32601, `method not found: ${method}`);
  }
}

export function serve(spec: McpSpec, input = process.stdin, output = process.stdout): void {
  const log = (e: Json) => {
    if (!spec.events_file) return;
    const entry = { ts: new Date().toISOString(), run: spec.run, task: spec.task, attempt: spec.attempt, role: spec.role, ...e };
    appendFileSync(spec.events_file, JSON.stringify(entry) + "\n");
  };
  const rl = createInterface({ input });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line);
    } catch {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      return;
    }
    const res = await handle(spec, msg, log);
    if (res) output.write(JSON.stringify(res) + "\n");
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const raw = process.env.HARNESS_MCP_SPEC;
  if (!raw) {
    process.stderr.write("harness-mcp: HARNESS_MCP_SPEC is not set\n");
    process.exit(2);
  }
  serve(JSON.parse(raw) as McpSpec);
}
