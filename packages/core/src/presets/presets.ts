import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
// Windows can't spawn `.cmd` files such as npm directly; cross-spawn runs them through cmd.exe with escaping.
import spawn from "cross-spawn";
import YAML from "yaml";
import { killGroup } from "../runners/process.js";
import { stripApiKeys } from "../runners/env.js";

export interface PresetParam {
  pattern?: string;
  default?: string;
  description?: string;
}

export interface Preset {
  run: string;
  params?: Record<string, PresetParam>;
  description?: string;
  timeout_s?: number;
  /** Relative to the environment root. */
  cwd?: string;
}

export type Presets = Record<string, Preset>;

export function loadPresets(projectRoot: string): Presets {
  const p = join(projectRoot, ".harness", "commands.yaml");
  if (!existsSync(p)) return {};
  return (YAML.parse(readFileSync(p, "utf8")) ?? {}) as Presets;
}

/** Shell-like word splitting with quotes, but no expansion of any kind. */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let any = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) cur += cmd[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (cur || any) out.push(cur);
      cur = "";
      any = false;
    } else if (c === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
    } else cur += c;
  }
  if (quote) throw new Error(`unterminated quote in preset command: ${cmd}`);
  if (cur || any) out.push(cur);
  return out;
}

export class PresetError extends Error {}

/**
 * Validates params against the preset's patterns and substitutes them into
 * individual argv elements. Never builds a shell string.
 */
export function buildPresetArgv(
  name: string,
  preset: Preset,
  params: Record<string, unknown>,
  builtins: Record<string, string> = {},
): string[] {
  const declared = preset.params ?? {};
  for (const k of Object.keys(params)) {
    if (!(k in declared)) throw new PresetError(`preset ${name}: unknown param ${k}`);
  }
  const values: Record<string, string> = { ...builtins };
  for (const [k, spec] of Object.entries(declared)) {
    const raw = params[k] ?? spec.default;
    if (raw === undefined) throw new PresetError(`preset ${name}: missing param ${k}`);
    if (typeof raw !== "string" && typeof raw !== "number") throw new PresetError(`preset ${name}: param ${k} must be a string`);
    const v = String(raw);
    if (spec.pattern && !new RegExp(spec.pattern).test(v)) throw new PresetError(`preset ${name}: param ${k} does not match ${spec.pattern}`);
    if (/[\0\n\r]/.test(v)) throw new PresetError(`preset ${name}: param ${k} contains control characters`);
    // cmd.exe may read these again inside a `.cmd` file, even when escaped.
    if (process.platform === "win32" && /[&|<>^%!"]/.test(v)) throw new PresetError(`preset ${name}: param ${k} contains Windows shell characters`);
    values[k] = v;
  }
  return tokenize(preset.run).map((tok) =>
    tok.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => {
      if (!(k in values)) throw new PresetError(`preset ${name}: placeholder {${k}} has no value`);
      return values[k]!;
    }),
  );
}

export interface PresetResult {
  preset: string;
  argv: string[];
  exit_code: number;
  output: string;
  duration_ms: number;
  timed_out: boolean;
}

export function runPreset(
  name: string,
  preset: Preset,
  params: Record<string, unknown>,
  opts: { cwd: string; builtins?: Record<string, string>; maxOutput?: number; signal?: AbortSignal },
): Promise<PresetResult> {
  const argv = buildPresetArgv(name, preset, params, opts.builtins);
  const started = Date.now();
  const max = opts.maxOutput ?? 200_000;
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: preset.cwd ? join(opts.cwd, preset.cwd) : opts.cwd,
      env: stripApiKeys(process.env).env,
      // Process groups are POSIX-only; on Windows a detached cmd.exe loses its children's output.
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    const add = (d: Buffer) => {
      if (out.length < max) out += d.toString("utf8");
    };
    child.stdout!.on("data", add);
    child.stderr!.on("data", add);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      setTimeout(() => killGroup(child, "SIGKILL"), 5000).unref();
    }, (preset.timeout_s ?? 1800) * 1000);
    const onAbort = () => killGroup(child, "SIGTERM");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    const finish = (code: number, extra = "") => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        preset: name,
        argv,
        exit_code: code,
        output: (out + extra).slice(-max),
        duration_ms: Date.now() - started,
        timed_out: timedOut,
      });
    };
    child.on("error", (e) => finish(127, `\n[harness] failed to start: ${e.message}`));
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)));
  });
}
