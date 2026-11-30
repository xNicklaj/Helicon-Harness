import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventBus } from "../events/bus.js";
import { harnessMcpEntry, type McpSpec } from "../mcp/harness-mcp.js";
import type { Presets } from "../presets/presets.js";
import { personaFor } from "../personas/personas.js";
import { resolveRole, type ResolveContext } from "../roles/resolve.js";
import type { Effort, EnvironmentKind, ModelEntry } from "../roles/types.js";
import type { CliRunner, McpServerSpec, RunIds, RunOutcome } from "../runners/types.js";
import { agyPluginName } from "../runners/agy.js";
import { SCHEMAS, validate, type CliName, type SchemaName, type SchemaTypes, type TaskSpec } from "../schemas/index.js";
import { newId } from "../util/ids.js";
import type { AccountPool } from "../scheduler/accounts.js";
import { hermes } from "../personas/personas.js";
import { systemPromptFor } from "./prompts.js";
import type { Project } from "./project.js";

export interface InvokeOptions<N extends SchemaName> {
  role: string;
  schema: N;
  prompt: string;
  cwd: string;
  /** Extra directories outside cwd the model may read. */
  addDirs?: string[];
  ids: RunIds;
  resolve?: ResolveContext;
  envKind: EnvironmentKind;
  task?: TaskSpec;
  /** Restrict to models on this CLI (engine reviews in the main checkout must run on Claude). */
  requireCli?: CliName;
  /** Read-only editor MCP access (reviewers in the main checkout). */
  readOnlyEditor?: boolean;
  journal?: string[];
  /** Harness-injected context sizes (failure history, scan summary) for the overhead view. */
  overhead?: Record<string, number>;
  dims?: Record<string, string | number | undefined>;
  signal?: AbortSignal;
}

export type InvokeResult<T> =
  | { ok: true; value: T; model: ModelEntry; effort: Effort; outcome: RunOutcome; persona: string }
  | { ok: false; kind: "infra" | "invalid" | "cancelled" | "unsafe"; error: string; model?: ModelEntry; effort?: Effort; outcome?: RunOutcome; persona?: string };

const READONLY_MCP_PATTERNS = ["get_*", "list_*", "find_*", "read_*", "query_*", "search_*", "describe_*", "inspect_*"];

/** A Claude PreToolUse hook that answers every call to a matching tool. */
function hook(matcher: string, permissionDecision: "allow" | "deny") {
  const out = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason: "MCP server selection for this run" } };
  return { matcher, hooks: [{ type: "command", command: `echo '${JSON.stringify(out)}'` }] };
}

/**
 * Session settings: the user's MCP servers selected for this run may be called unasked; agy roles also get their deny rules.
 * `runServers` are the harness and project servers handed to this run, which keep their own allow rules.
 */
function runSettings(cli: CliName, role: string, deny: string[], allowExtra: string[], runServers: string[], selected: string[]): Record<string, unknown> | undefined {
  if (cli === "agy") {
    const allow = [...allowExtra, ...runServers.map((n) => `${agyPluginName(role)}_${n}`).map((n) => `mcp(${n}/*)`), ...selected.map((n) => `mcp(${n}/*)`)];
    const permissions = { ...(deny.length ? { deny } : {}), ...(allow.length ? { allow } : {}) };
    return Object.keys(permissions).length ? { permissions } : undefined;
  }
  if (!selected.length) return undefined; // --strict-mcp-config already keeps the user's servers out
  // Deny the rest outright: the user's own allow rules would otherwise let an unselected server through.
  const names = (list: string[]) => list.map((n) => n.replace(/[^\w-]/g, "_")).join("|");
  return { hooks: { PreToolUse: [hook(`^mcp__(${names(selected)})__`, "allow"), hook(`^mcp__(?!(${names([...selected, ...runServers])})__)`, "deny")] } };
}

/**
 * Turns a role + inputs into one headless CLI run (plus at most one resume
 * for a missing/invalid result), honouring fallbacks, quota pauses and the
 * cross-family rule.
 */
export class RoleInvoker {
  /** The user's MCP servers selected for each active run, by run id. */
  readonly selectedMcp = new Map<string, string[]>();

  constructor(
    private project: Project,
    private bus: EventBus,
    private runners: Record<CliName, CliRunner>,
    private pool: AccountPool,
  ) {}

  async invoke<N extends SchemaName>(o: InvokeOptions<N>): Promise<InvokeResult<SchemaTypes[N]>> {
    const cfg = this.project.layered.config;
    const resolved = resolveRole(cfg, o.role, o.resolve ?? {});
    let chain = resolved.chain;
    if (o.requireCli) chain = chain.filter((m) => m.cli === o.requireCli);
    if (chain.length === 0) return { ok: false, kind: "invalid", error: `no model for role ${o.role} on ${o.requireCli}` };

    let waitingAnnounced = false;
    for (;;) {
      if (o.signal?.aborted) return { ok: false, kind: "cancelled", error: "cancelled" };
      const model = chain.find((m) => !this.pool.isPaused(m.cli));
      if (!model) {
        if (!waitingAnnounced) {
          waitingAnnounced = true;
          const fam = chain[0]!.family;
          this.bus.emit({ type: "task.waiting", ...o.ids, data: { role: o.role, reason: resolved.isReview ? "waiting for review" : "quota paused", family: fam } });
          if (resolved.isReview && o.ids.task) {
            this.bus.emit({ type: "studio.message", ...o.ids, data: { persona: "Hermes", text: hermes.waitingReview(o.ids.task, fam), raw: "task.waiting" } });
          }
        }
        try {
          await this.pool.waitForAny([...new Set(chain.map((m) => m.cli))], o.signal);
        } catch {
          return { ok: false, kind: "cancelled", error: "cancelled" };
        }
        continue;
      }
      const release = await this.pool.acquire(model.cli, o.signal).catch(() => undefined);
      if (!release) return { ok: false, kind: "cancelled", error: "cancelled" };
      try {
        const r = await this.runOnce(o, model, resolved.effort, resolved.tier);
        if (r === "quota") continue; // pool paused that account; fallback chain applies on the next loop
        return r;
      } finally {
        release();
      }
    }
  }

  private async runOnce<N extends SchemaName>(
    o: InvokeOptions<N>,
    model: ModelEntry,
    effort: Effort,
    tier: string | undefined,
  ): Promise<InvokeResult<SchemaTypes[N]> | "quota"> {
    const p = this.project;
    const cfg = p.layered.config;
    const rc = cfg.roles[o.role]!;
    const persona = personaFor(p.cast, { family: model.family, tier: model.tier, model: model.id }, cfg.personas);
    let system = systemPromptFor(o.role, p.root, rc.system_prompt);
    if (persona.promptLine) system += `\n\n${persona.promptLine}`;

    const tools = [...(rc.tools ?? [])];
    if (rc.bash) tools.push("Bash");
    // Skills and slash commands load either way; Claude can only invoke them with this tool. Tool-less roles stay tool-less.
    if (tools.length && !tools.includes("Skill")) tools.push("Skill");
    const disallowed = [...(rc.disallowed_tools ?? [])];
    if (!rc.bash) disallowed.push("Bash");
    if (!rc.allow_subagents) disallowed.push("Task", "Agent");
    const canWriteFiles = tools.some((t) => ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(t));
    const readOnly = !canWriteFiles && !tools.includes("Bash");
    const { servers, allowed, eventsFile } = this.mcpFor(o, rc.commands ?? [], model.cli, canWriteFiles);
    // Tool-less roles get no MCP; a project server of the same name keeps its own rules.
    const selected = tools.length ? (this.selectedMcp.get(o.ids.run ?? "") ?? []).filter((n) => !servers[n]) : [];
    const permissionMode =
      model.cli === "claude"
        ? rc.permission_mode ?? (readOnly ? "dontAsk" : "acceptEdits")
        : rc.bash && o.envKind !== "main"
          ? "bypassPermissions" // agy: only for a role granted a shell, never in the main checkout
          : rc.permission_mode;
    // Headless agy denies write_file unless allowed when --dangerously-skip-permissions isn't passed; deny rules block shell/writes.
    const deny = [...(rc.bash ? [] : ["command(*)"]), ...(readOnly ? ["write_file(*)"] : [])];
    const allowExtra = !readOnly && permissionMode !== "bypassPermissions" ? ["write_file(*)"] : [];
    const timeouts = cfg.timeouts;
    const dims = {
      role: o.role,
      persona: persona.name,
      persona_scope: persona.scope,
      tier: model.tier ?? tier,
      task_kind: o.task?.kind,
      journal_lines: o.journal?.length,
      journal: o.journal?.length ? o.journal.join("\n") : undefined,
      system_prompt_chars: system.length,
      persona_chars: persona.promptLine?.length ?? 0,
      ...Object.fromEntries(Object.entries(o.overhead ?? {}).map(([k, v]) => [`${k}_chars`, v])),
      ...o.dims,
    };
    const base = {
      role: o.role,
      model,
      effort,
      cwd: o.cwd,
      addDirs: o.addDirs,
      systemPrompt: system,
      schema: SCHEMAS[o.schema] as object,
      tools,
      allowedTools: [...tools, ...allowed],
      disallowedTools: disallowed,
      mcpServers: servers,
      permissionMode,
      userMcp: selected.length > 0,
      settings: runSettings(model.cli, o.role, deny, allowExtra, Object.keys(servers), selected),
      maxTurns: rc.max_turns,
      ids: o.ids,
      dims,
      wallMs: timeouts.wall_minutes * 60_000,
      inactivityMs: timeouts.inactivity_minutes * 60_000,
      graceMs: timeouts.kill_grace_s * 1000,
      signal: o.signal,
      env: { HARNESS_RUN: o.ids.run ?? "", HARNESS_TASK: o.ids.task ?? "", HARNESS_ROLE: o.role, ...(p.yaml.vcs === "diversion" ? { DIVERSION_NO_PROMPT: "1" } : {}) },
    };
    const runner = this.runners[model.cli];
    let outcome = await runner.run({ ...base, prompt: o.prompt });
    this.ingestMcpEvents(eventsFile, o.ids);
    this.noteServedModel(persona.name, model, outcome.servedModel, o.ids);

    const fail = (kind: "infra" | "invalid" | "cancelled" | "unsafe", error: string) =>
      ({ ok: false as const, kind, error, model, effort, outcome, persona: persona.name });

    const handleInfra = (): InvokeResult<SchemaTypes[N]> | "quota" | undefined => {
      if (outcome.status === "quota") {
        this.pool.pause(model.cli, outcome.retryAfterS, { run: o.ids.run, task: o.ids.task });
        return "quota";
      }
      if (outcome.status === "cancelled") return fail("cancelled", "cancelled");
      if (outcome.status === "unsafe") return fail("unsafe", outcome.error ?? "unsafe");
      if (outcome.status === "timeout" || outcome.status === "crashed" || outcome.status === "error") return fail("infra", outcome.error ?? outcome.status);
      return undefined;
    };
    const infra = handleInfra();
    if (infra) return infra;

    let check = outcome.structured !== undefined ? validate(o.schema, outcome.structured) : undefined;
    if (!check?.ok && outcome.sessionId) {
      // Resume the session once asking for the structured result.
      const why = check && !check.ok ? `It failed validation: ${check.errors.join("; ")}.` : "No structured result was returned.";
      outcome = await runner.run({ ...base, prompt: `${why} Return the final structured result now, matching the schema exactly.`, resumeSessionId: outcome.sessionId });
      this.ingestMcpEvents(eventsFile, o.ids);
      const infra2 = handleInfra();
      if (infra2) return infra2;
      check = outcome.structured !== undefined ? validate(o.schema, outcome.structured) : undefined;
    }
    if (eventsFile) rmSync(eventsFile, { force: true });
    if (!check) return fail("invalid", outcome.error ?? "no structured result");
    if (!check.ok) return fail("invalid", `schema: ${check.errors.join("; ")}`);
    this.pool.succeeded(model.cli);
    return { ok: true, value: check.value, model, effort, outcome, persona: persona.name };
  }

  /** Alias upgrades keep the person; the history records the model change (§2b). */
  private noteServedModel(persona: string, model: ModelEntry, served: string | undefined, ids: RunIds): void {
    if (!served || persona.startsWith("Guest")) return;
    const file = join(this.project.stateDir, "served-models.json");
    const seen: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const key = `${model.id}@${model.cli}`;
    const prev = seen[key];
    if (prev === served) return;
    seen[key] = served;
    writeFileSync(file, JSON.stringify(seen, null, 2));
    if (prev) {
      this.bus.emit({ type: "model.changed", ...ids, data: { persona, alias: key, from: prev, to: served } });
      this.bus.emit({ type: "studio.message", ...ids, data: { persona: "Hermes", text: `${key} now serves ${served} (was ${prev}). ${persona} came back from training.`, raw: "model.changed" } });
    }
  }

  private mcpFor(o: InvokeOptions<SchemaName>, commands: string[], cli: CliName, allowDelete: boolean): { servers: Record<string, McpServerSpec>; allowed: string[]; eventsFile?: string } {
    const p = this.project;
    const rc = p.layered.config.roles[o.role]!;
    const servers: Record<string, McpServerSpec> = {};
    const allowed: string[] = [];
    let eventsFile: string | undefined;
    const presets: Presets = {};
    for (const c of commands) if (p.presets[c]) presets[c] = p.presets[c]!;
    const hasPresets = Object.keys(presets).length > 0;
    if (hasPresets || allowDelete) {
      const dir = join(p.stateDir, "mcp-events");
      mkdirSync(dir, { recursive: true });
      eventsFile = join(dir, `${newId("mcp", 6)}.jsonl`);
      const spec: McpSpec = {
        presets,
        cwd: o.cwd,
        builtins: { project: p.yaml.project_file ? join(o.cwd, p.yaml.project_file) : o.cwd },
        events_file: eventsFile,
        run: o.ids.run,
        task: o.ids.task,
        attempt: o.ids.attempt,
        role: o.role,
        allow_delete: allowDelete,
      };
      servers.harness = { type: "stdio", command: process.execPath, args: [harnessMcpEntry()], env: { HARNESS_MCP_SPEC: JSON.stringify(spec) } };
      if (hasPresets) allowed.push("mcp__harness__run_preset");
      if (allowDelete) allowed.push("mcp__harness__delete_file");
      allowed.push("mcp__harness__report_progress");
    }
    const wanted = (o.task?.mcp_servers ?? []).filter((s) => !rc.mcp_servers || rc.mcp_servers.includes(s));
    for (const name of wanted) {
      const spec = p.mcpGroups[name];
      if (!spec) continue;
      // agy's blanket MCP allow cannot be narrowed to some of a server's tools, so a restricted server is left out.
      if (cli === "agy" && (o.readOnlyEditor || rc.mcp_tools?.length)) {
        this.bus.emit({ type: "warning", ...o.ids, data: { source: "mcp", message: `${name} not given to ${o.role} on agy: its tools are restricted` } });
        continue;
      }
      servers[name] = spec;
      if (o.readOnlyEditor && cli === "claude") {
        const patterns = rc.mcp_tools?.length ? rc.mcp_tools : READONLY_MCP_PATTERNS.map((x) => `mcp__${name}__${x}`);
        allowed.push(...patterns);
      } else if (rc.mcp_tools?.length) allowed.push(...rc.mcp_tools);
      else allowed.push(`mcp__${name}`);
    }
    return { servers, allowed, eventsFile };
  }

  private ingestMcpEvents(file: string | undefined, ids: RunIds): void {
    if (!file || !existsSync(file)) return;
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    rmSync(file, { force: true });
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as Record<string, unknown>;
        const type = e.type === "progress" ? "studio.message" : e.type === "preset.ran" ? "preset.ran" : "tool.called";
        this.bus.emit({ type, actor: `agent:${String(e.role ?? "worker")}`, ...ids, data: { source: "harness-mcp", ...e } });
      } catch {
        /* skip malformed */
      }
    }
  }
}
