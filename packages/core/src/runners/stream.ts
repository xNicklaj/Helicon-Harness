import type { EventBus } from "../events/bus.js";
import { newId } from "../util/ids.js";
import type { RunIds, UsageTotals } from "./types.js";

const QUOTA_RE = /usage limit|rate[ _-]?limit|quota|too many requests|\b429\b|resource[_ ]exhausted|limit reached|resets? (at|in)/i;

export function looksLikeQuota(text: string | undefined): boolean {
  return !!text && QUOTA_RE.test(text);
}

/** Best-effort "resets in N minutes/seconds" or unix-timestamp extraction. */
export function parseRetryAfter(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const mins = text.match(/(?:in|after)\s+(\d+)\s*(?:min|minutes?)/i);
  if (mins) return Number(mins[1]) * 60;
  const secs = text.match(/(?:in|after)\s+(\d+)\s*(?:s|sec|seconds?)\b/i);
  if (secs) return Number(secs[1]);
  const hours = text.match(/(?:in|after)\s+(\d+)\s*(?:h|hours?)\b/i);
  if (hours) return Number(hours[1]) * 3600;
  const ts = text.match(/\|(\d{10})\b/); // "usage limit reached|1735689600"
  if (ts) return Math.max(0, Number(ts[1]) - Math.floor(now / 1000));
  return undefined;
}

export const zeroUsage = (): UsageTotals => ({ input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0 });

export function normUsage(u: Record<string, unknown> | undefined): UsageTotals {
  const n = (k: string) => (typeof u?.[k] === "number" ? (u[k] as number) : 0);
  return {
    input_tokens: n("input_tokens") || n("inputTokens") || n("prompt_tokens") || n("promptTokenCount"),
    output_tokens: n("output_tokens") || n("outputTokens") || n("completion_tokens") || n("candidatesTokenCount"),
    cache_write_tokens: n("cache_creation_input_tokens") || n("cacheCreationInputTokens") || n("cache_write_tokens"),
    cache_read_tokens: n("cache_read_input_tokens") || n("cacheReadInputTokens") || n("cache_read_tokens") || n("cachedContentTokenCount"),
  };
}

function addUsage(a: UsageTotals, b: UsageTotals): void {
  a.input_tokens += b.input_tokens;
  a.output_tokens += b.output_tokens;
  a.cache_write_tokens += b.cache_write_tokens;
  a.cache_read_tokens += b.cache_read_tokens;
}

type Ev = Record<string, unknown>;
type ToolResults = Array<{ tool: string; size: number }>;

/** agy nests each payload under its event name; maps one event onto the Claude shape. */
function fromAgy(ev: Ev): Ev[] {
  const name = String(ev.event);
  const p = (ev[name] ?? {}) as Ev;
  const session_id = ev.conversation_id ?? p.conversation_id;
  if (name === "init") return [{ ...p, type: "system", subtype: "init", session_id }];
  if (name === "result") {
    // agy's totals cover the whole conversation, so a --resume would count twice: usage comes from the turns.
    // shortcut: usage agy doesn't report per step (possibly subagents) is missed; diff the totals if that matters.
    return [{ ...p, type: "result", subtype: p.status, session_id, is_error: p.status !== "SUCCESS", result: p.response || p.error, usage: undefined, num_turns: undefined }];
  }
  const id = `step_${p.step_index}`;
  if (p.step_type === "agent_response" && p.usage) return [{ type: "assistant", session_id, message: { id, usage: p.usage } }];
  if (p.step_type === "tool" && p.state !== "ACTIVE") {
    const info = (p.tool_info ?? {}) as { parameters?: unknown; output?: unknown; error?: { message?: string } };
    return [
      { type: "assistant", session_id, message: { content: [{ type: "tool_use", id, name: p.tool_name, input: info.parameters }] } },
      { type: "user", session_id, message: { content: [{ type: "tool_result", tool_use_id: id, content: info.output ?? info.error?.message ?? "", is_error: p.state === "ERROR" }] } },
    ];
  }
  return [{ type: name, session_id }];
}

/** Live-view limits: the screen shows an excerpt, the transcript keeps everything. */
const MAX_LIVE_ARG = 300;
const MAX_LIVE_OUTPUT = 2000;
const MAIN_ARGS = ["file_path", "notebook_path", "command", "CommandLine", "pattern", "Pattern", "query", "Query", "url", "Url", "path", "Path"];

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** The one argument that says what a tool call is about. */
function mainArg(input: unknown): string {
  const i = (input ?? {}) as Ev;
  const v = MAIN_ARGS.map((k) => i[k]).find((x) => typeof x === "string") ?? Object.values(i).find((x) => typeof x === "string");
  return clip(String(v ?? ""), MAX_LIVE_ARG);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content ? JSON.stringify(content) : "";
  return content.map((c: Ev) => (typeof c?.text === "string" ? c.text : `[${String(c?.type)}]`)).join("\n");
}

/**
 * Parses a CLI's stream-json output (Claude Code's format; Antigravity's is
 * mapped onto the same fields by `fromAgy`). Emits `cli.event`,
 * `tool.called` and `usage.turn` events; keeps the raw transcript. `agent.live`
 * events carry what the agent is doing right now, for screens only (never persisted).
 */
export class StreamAccumulator {
  sessionId?: string;
  structured?: unknown;
  resultEvent?: Record<string, unknown>;
  initEvent?: Record<string, unknown>;
  finalText?: string;
  turnUsage = zeroUsage();
  /** `turnUsage` without subagent turns: what Claude's `result.usage` covers. */
  mainUsage = zeroUsage();
  readonly transcript: string[] = [];
  readonly nonJson: string[] = [];
  private seenMessages = new Set<string>();
  private toolNames = new Map<string, string>();
  /** Tool results that entered the context since the last assistant turn. */
  private pendingResults: ToolResults = [];
  /** Per parent: a message announced by a partial `message_start`, still waiting for its final usage. */
  private open = new Map<string | undefined, { id: string; usage: Ev; results: ToolResults }>();

  constructor(
    private bus: EventBus,
    private ids: RunIds,
    private dims: Record<string, string | number | undefined>,
    private actor: `agent:${string}`,
    /** Tells this invocation's `agent.live` events apart from those of agents running alongside it. */
    private agent = newId("agent"),
  ) {}

  live(data: Ev): void {
    this.bus.emit({ type: "agent.live", actor: this.actor, ...this.ids, data: { agent: this.agent, ...data } });
  }

  handleLine(line: string): void {
    let ev: Record<string, unknown> | undefined;
    try {
      ev = JSON.parse(line);
    } catch {
      if (line.trim()) this.nonJson.push(line);
    }
    // Token-by-token deltas stay out of the transcript and the history, which they would swamp.
    if (ev?.type === "stream_event") return this.handlePartial(ev);
    this.transcript.push(line);
    if (!ev || typeof ev !== "object") return;
    if (ev.event === "step_update") this.liveAgy((ev.step_update ?? {}) as Ev);
    for (const e of typeof ev.event === "string" ? fromAgy(ev) : [ev]) this.handleEvent(e);
  }

  /** agy streams text in pieces (`DONE` carries the last one) and announces a tool while it runs. */
  private liveAgy(p: Ev): void {
    const id = `step_${p.step_index}`;
    if (p.step_type === "agent_response" && typeof p.text_delta === "string" && p.text_delta) this.live({ kind: "text", id, text: p.text_delta });
    // A finished tool step reaches the screen through the shared tool_use path.
    if (p.step_type === "tool" && p.state === "ACTIVE") this.live({ kind: "tool", id, tool: String(p.tool_name), arg: mainArg((p.tool_info as Ev | undefined)?.parameters) });
  }

  /** An `assistant` event only has the starting output count; the final one arrives in `message_delta`. */
  private handlePartial(ev: Ev): void {
    const parent = (ev.parent_tool_use_id as string | null | undefined) ?? undefined;
    const e = (ev.event ?? {}) as { type?: string; message?: { id: string; usage: Ev }; usage?: Ev; index?: number; delta?: Ev };
    if (e.type === "message_start" && e.message) {
      this.seenMessages.add(e.message.id); // so the `assistant` events don't count it
      this.open.set(parent, { ...e.message, results: this.pendingResults.splice(0) });
    }
    const m = this.open.get(parent);
    if (e.type === "content_block_delta") {
      // Thinking is often empty (only a signature arrives): show it when there are real words, never otherwise.
      const kind = e.delta?.type === "text_delta" ? "text" : e.delta?.type === "thinking_delta" ? "thinking" : undefined;
      const text = kind && e.delta?.[kind];
      if (typeof text === "string" && text) this.live({ kind, id: `${m?.id ?? parent}:${e.index}`, text });
    }
    if (e.type === "message_delta" && m) {
      this.open.delete(parent);
      this.countTurn(m.id, { ...m.usage, ...e.usage }, parent, m.results);
    }
  }

  /** Call when the CLI exits: a killed run still counts what its unfinished messages reported. */
  flush(): void {
    for (const [parent, m] of this.open) this.countTurn(m.id, m.usage, parent, m.results);
    this.open.clear();
  }

  private countTurn(mid: string | undefined, usage: Ev, parent: string | undefined, results: ToolResults): void {
    const u = normUsage(usage);
    addUsage(this.turnUsage, u);
    if (!parent) {
      addUsage(this.mainUsage, u);
      // What this turn read is what fills the agent's context window; a subagent has its own.
      const tokens = u.input_tokens + u.cache_write_tokens + u.cache_read_tokens;
      if (tokens) this.live({ kind: "context", tokens });
    }
    this.bus.emit({
      type: "usage.turn",
      actor: this.actor,
      ...this.ids,
      data: {
        ...this.dims,
        ...u,
        message_id: mid,
        parent_tool_use_id: parent,
        subagent: parent ? "true" : undefined,
        tool: results.map((t) => t.tool).join(",") || undefined,
        result_size: results.reduce((a, t) => a + t.size, 0) || undefined,
      },
    });
  }

  private handleEvent(ev: Record<string, unknown>): void {
    const type = String(ev.type ?? ev.event ?? "unknown");
    const sid = (ev.session_id ?? ev.sessionId ?? ev.conversation_id ?? ev.conversationId) as string | undefined;
    if (sid) this.sessionId = sid;
    const parent = (ev.parent_tool_use_id as string | null | undefined) ?? undefined;
    const summary: Record<string, unknown> = { type, subtype: ev.subtype };

    if (type === "system" && ev.subtype === "init") {
      this.initEvent = ev;
      summary.model = ev.model;
      summary.apiKeySource = ev.apiKeySource;
      summary.mcp_servers = ev.mcp_servers;
    }

    if (type === "assistant" || type === "message" || type === "model") {
      const msg = (ev.message ?? ev) as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      const tools: string[] = [];
      for (const c of content) {
        if (c.type === "tool_use") {
          const name = String(c.name);
          tools.push(name);
          if (c.id) this.toolNames.set(String(c.id), name);
          this.bus.emit({
            type: "tool.called",
            actor: this.actor,
            ...this.ids,
            data: { tool: name, tool_use_id: c.id, input: c.input, parent_tool_use_id: parent, ...pick(this.dims, ["role", "model", "cli"]) },
          });
          this.live({ kind: "tool", id: String(c.id), tool: name, arg: mainArg(c.input) });
        } else if (c.type === "text" && typeof c.text === "string") {
          this.finalText = c.text;
        }
      }
      if (tools.length) summary.tools = tools;
      const mid = (msg.id as string | undefined) ?? undefined;
      const usage = msg.usage as Record<string, unknown> | undefined;
      // Count each message once: the stream repeats usage per content block.
      if (usage && (!mid || !this.seenMessages.has(mid))) {
        if (mid) this.seenMessages.add(mid);
        this.countTurn(mid, usage, parent, this.pendingResults.splice(0));
      }
    }

    if (type === "user" || type === "tool_result") {
      const msg = (ev.message ?? ev) as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      for (const c of content) {
        if (c.type === "tool_result") {
          const tool = this.toolNames.get(String(c.tool_use_id)) ?? "unknown";
          const size = typeof c.content === "string" ? c.content.length : JSON.stringify(c.content ?? "").length;
          this.pendingResults.push({ tool, size });
          this.live({ kind: "output", id: String(c.tool_use_id), text: clip(resultText(c.content), MAX_LIVE_OUTPUT), error: c.is_error === true });
        }
      }
    }

    if (type === "result" || "structured_output" in ev) {
      this.resultEvent = ev;
      if ("structured_output" in ev && ev.structured_output !== undefined && ev.structured_output !== null) {
        this.structured = ev.structured_output;
      }
      if (typeof ev.result === "string") this.finalText = ev.result;
      summary.is_error = ev.is_error;
      summary.num_turns = ev.num_turns;
    }

    this.bus.emit({ type: "cli.event", actor: this.actor, ...this.ids, data: { ...summary, cli: this.dims.cli, parent_tool_use_id: parent } });
  }

  /**
   * Claude's `modelUsage` and cost: the only totals that include subagents and background calls.
   * They cover the whole session, so a resumed run's share is the difference from the run before.
   */
  sessionUsage(): (UsageTotals & { cost_equiv?: number }) | undefined {
    const r = this.resultEvent;
    if (!r?.modelUsage) return undefined;
    const total = zeroUsage();
    for (const m of Object.values(r.modelUsage as Record<string, Ev>)) addUsage(total, normUsage(m));
    return { ...total, cost_equiv: typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined };
  }

  /** This invocation's totals from the final result event (Claude: main loop only). */
  resultUsage(): (UsageTotals & { turns?: number; duration_ms?: number; cost_equiv?: number }) | undefined {
    const r = this.resultEvent;
    if (!r) return undefined;
    const u = (r.usage ?? r.stats ?? r.usageMetadata) as Record<string, unknown> | undefined;
    if (!u) return undefined;
    return {
      ...normUsage(u),
      turns: typeof r.num_turns === "number" ? r.num_turns : undefined,
      duration_ms: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
      cost_equiv: typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined,
    };
  }

  /** When the CLI printed a single JSON object with the result in it. */
  structuredFromText(): unknown {
    if (this.structured !== undefined) return this.structured;
    // fallback: the last line that parses as an object with structured_output
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      try {
        const o = JSON.parse(this.transcript[i]!);
        if (o && typeof o === "object" && o.structured_output) return o.structured_output;
      } catch {
        /* ignore */
      }
    }
    return undefined;
  }
}

function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
