import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BaseRunner, type BuiltInvocation, type RunnerOptions } from "./base.js";
import type { RunRequest } from "./types.js";
import type { EventBus } from "../events/bus.js";

/**
 * Antigravity CLI flags are not fully documented; everything version-dependent
 * lives here. Defaults confirmed by Spike #0 on agy 1.5.20.
 */
export interface AgyFlavor {
  /** Takes the prompt as its value, so it is only passed in "arg" mode; piped stdin implies print mode. */
  printFlag: string;
  outputFormatArgs: string[];
  modelFlag: string;
  /** How the system prompt is injected. `prompt_prefix` never touches project files. */
  systemPrompt: { strategy: "prompt_prefix" } | { strategy: "rules_file"; flag: string };
  /** How the result schema is passed; undefined = describe it in the prompt only. */
  schema?: { flag: string; as: "json" | "file" };
  resumeFlag: string;
  /** Used only for roles granted a shell, inside disposable environments (throwaway/worktree). */
  skipPermissionsFlag: string;
  /** Inline settings JSON for this session; carries the deny rules for roles without a shell or write tools. */
  settingsFlag: string;
  /** Repeatable flag granting read access to a directory outside cwd. */
  addDirFlag: string;
  /** Effort encoding: model-id suffix (`gemini-4-hydrogen-xhigh`) or a flag. */
  /** `xhigh`: model ids that accept it; no agy model accepts `max`, and the rest stop at `high`. */
  effort: { style: "suffix" } | { style: "flag"; flag: string; xhigh: string[] } | { style: "none" };
  /** Wrap in a pseudo-terminal (known non-TTY bugs). `script` uses util-linux script(1). */
  pty: "none" | "script";
  /** How the prompt reaches agy. A pty has no clean EOF on stdin, so pty mode always uses "arg". */
  promptVia: "stdin" | "arg";
  extraArgs: string[];
}

export const DEFAULT_AGY_FLAVOR: AgyFlavor = {
  printFlag: "--print",
  outputFormatArgs: ["--output-format", "stream-json"],
  modelFlag: "--model",
  systemPrompt: { strategy: "prompt_prefix" },
  schema: { flag: "--json-schema", as: "json" },
  resumeFlag: "--conversation",
  skipPermissionsFlag: "--dangerously-skip-permissions",
  settingsFlag: "--settings",
  addDirFlag: "--add-dir",
  effort: { style: "flag", flag: "--effort", xhigh: ["gemini-4-hydrogen", "gemini-4-neon"] },
  pty: "none",
  promptVia: "stdin",
  extraArgs: [],
};

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Workspace plugin that carries a run's MCP servers; agy names each `<plugin>_<server>` in permission rules. */
export const agyPluginName = (role: string) => `helicon-${role}`;

export class AgyRunner extends BaseRunner {
  readonly cli = "agy" as const;
  constructor(bus: EventBus, opts: RunnerOptions, readonly flavor: AgyFlavor = DEFAULT_AGY_FLAVOR) {
    super(bus, opts);
  }

  modelArg(req: RunRequest): string {
    if (this.flavor.effort.style === "suffix" && req.model.effort_style !== "none" && req.effort !== "medium") {
      return `${req.model.id}-${req.effort}`;
    }
    return req.model.id;
  }

  protected build(req: RunRequest): BuiltInvocation {
    const f = this.flavor;
    // Per-run generated files live only in .harness/run/ (excluded from git) and are deleted on exit.
    const runDir = join(req.cwd, ".harness", "run", `agy-${req.ids.task ?? req.role}-${req.ids.attempt ?? 0}-${process.pid}-${Date.now()}`);
    let wroteFiles = false;
    const ensureDir = () => {
      if (!wroteFiles) mkdirSync(runDir, { recursive: true });
      wroteFiles = true;
    };
    const a: string[] = [...f.outputFormatArgs, f.modelFlag, this.modelArg(req)];
    if (f.effort.style === "flag" && req.model.effort_style !== "none") {
      const over = req.effort === "max" || req.effort === "xhigh";
      a.push(f.effort.flag, !over ? req.effort : f.effort.xhigh.includes(req.model.id) ? "xhigh" : "high");
    }
    let prompt = req.prompt;
    if (req.systemPrompt) {
      if (f.systemPrompt.strategy === "rules_file") {
        ensureDir();
        const p = join(runDir, "rules.md");
        writeFileSync(p, req.systemPrompt);
        a.push(f.systemPrompt.flag, p);
      } else {
        prompt = `<harness_instructions>\n${req.systemPrompt}\n</harness_instructions>\n\n${req.prompt}`;
      }
    }
    if (f.schema) {
      if (f.schema.as === "json") a.push(f.schema.flag, JSON.stringify(req.schema));
      else {
        ensureDir();
        const p = join(runDir, "schema.json");
        writeFileSync(p, JSON.stringify(req.schema));
        a.push(f.schema.flag, p);
      }
    } else {
      prompt += `\n\nReturn your final answer as JSON matching this schema:\n${JSON.stringify(req.schema)}`;
    }
    // agy has no per-run MCP flag; it loads servers from plugins in the workspace (excluded from git, deleted on exit).
    let pluginDir: string | undefined;
    let newParents: string[] = [];
    if (Object.keys(req.mcpServers).length) {
      const agents = join(req.cwd, ".agents");
      newParents = [join(agents, "plugins"), agents].filter((d) => !existsSync(d));
      const name = agyPluginName(req.role);
      pluginDir = join(agents, "plugins", name);
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name }));
      writeFileSync(join(pluginDir, "mcp_config.json"), JSON.stringify({ mcpServers: req.mcpServers }));
    }
    if (req.permissionMode === "bypassPermissions") a.push(f.skipPermissionsFlag);
    if (req.settings) a.push(f.settingsFlag, JSON.stringify(req.settings));
    if (req.resumeSessionId) a.push(f.resumeFlag, req.resumeSessionId);
    for (const d of req.addDirs ?? []) a.push(f.addDirFlag, d);
    a.push(...f.extraArgs);

    const cleanup = () => {
      if (wroteFiles) rmSync(runDir, { recursive: true, force: true });
      if (pluginDir) rmSync(pluginDir, { recursive: true, force: true });
      for (const d of newParents) rmdirSync(d); // throws, and so keeps the folder, if something else is in it
    };
    const viaArg = f.pty === "script" || f.promptVia === "arg";
    if (viaArg) a.push(`${f.printFlag}=${prompt}`);
    if (f.pty === "script") {
      const cmdline = [this.opts.binary, ...a].map(shellQuote).join(" ") + " </dev/null";
      return { cmd: "script", args: ["-q", "-e", "-f", "-c", cmdline, "/dev/null"], stdin: "", cleanup };
    }
    return { cmd: this.opts.binary, args: a, stdin: viaArg ? "" : prompt, cleanup };
  }
}
