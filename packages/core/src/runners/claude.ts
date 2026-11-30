import { BaseRunner, type BuiltInvocation, type RunnerOptions } from "./base.js";
import type { RunRequest } from "./types.js";
import type { EventBus } from "../events/bus.js";

export interface ClaudeFlavor {
  /** Pass `--max-turns` (confirm in Spike #0 for your installed version). */
  maxTurnsFlag: boolean;
  /** `--setting-sources` value, e.g. "user,project"; undefined = CLI default. */
  settingSources?: string;
  extraArgs: string[];
}

export const DEFAULT_CLAUDE_FLAVOR: ClaudeFlavor = { maxTurnsFlag: true, extraArgs: [] };

/**
 * Claude Code runner: everything goes through flags, so no per-run files are
 * needed (system prompt via --append-system-prompt, settings via --settings,
 * MCP via --mcp-config JSON + --strict-mcp-config unless the run selected user servers).
 */
export class ClaudeRunner extends BaseRunner {
  readonly cli = "claude" as const;
  constructor(bus: EventBus, opts: RunnerOptions, private flavor: ClaudeFlavor = DEFAULT_CLAUDE_FLAVOR) {
    super(bus, { guardApiKeySource: true, ...opts });
  }

  buildArgs(req: RunRequest): string[] {
    const a: string[] = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--input-format", "text"];
    a.push("--model", req.model.id);
    if (req.model.effort_style !== "none") a.push("--effort", req.effort);
    if (req.systemPrompt) a.push("--append-system-prompt", req.systemPrompt);
    a.push("--tools", req.tools.join(","));
    if (req.allowedTools.length) a.push("--allowedTools", req.allowedTools.join(","));
    if (req.disallowedTools.length) a.push("--disallowedTools", req.disallowedTools.join(","));
    a.push("--mcp-config", JSON.stringify({ mcpServers: req.mcpServers }));
    if (!req.userMcp) a.push("--strict-mcp-config");
    if (req.permissionMode) a.push("--permission-mode", req.permissionMode);
    a.push("--json-schema", JSON.stringify(req.schema));
    if (req.maxTurns && this.flavor.maxTurnsFlag) a.push("--max-turns", String(req.maxTurns));
    if (req.settings) a.push("--settings", JSON.stringify(req.settings));
    if (this.flavor.settingSources !== undefined) a.push("--setting-sources", this.flavor.settingSources);
    if (req.resumeSessionId) a.push("--resume", req.resumeSessionId);
    for (const d of req.addDirs ?? []) a.push("--add-dir", d);
    a.push(...this.flavor.extraArgs);
    return a;
  }

  protected build(req: RunRequest): BuiltInvocation {
    return { cmd: this.opts.binary, args: this.buildArgs(req), stdin: req.prompt };
  }
}
