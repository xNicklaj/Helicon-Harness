import type { EventBus } from "../events/bus.js";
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

/**
 * Parses a CLI's stream-json output (Claude Code's format; Antigravity's is
 * mapped onto the same fields where it reports them). Emits `cli.event`,
 * `tool.called` and `usage.turn` events; keeps the raw transcript.
 */
export class StreamAccumulator {
  sessionId?: string;
  structured?: unknown;
  resultEvent?: Record<string, unknown>;
  initEvent?: Record<string, unknown>;
  finalText?: string;
  turnUsage = zeroUsage();
  readonly transcript: string[] = [];
  readonly nonJson: string[] = [];
  private seenMessages = new Set<string>();
  private toolNames = new Map<string, string>();
  /** Tool results that entered the context since the last assistant turn. */
  private pendingResults: Array<{ tool: string; size: number }> = [];

  constructor(
    private bus: EventBus,
    private ids: RunIds,
    private dims: Record<string, string | number | undefined>,
    private actor: `agent:${string}`,
  ) {}

  handleLine(line: string): void {
    this.transcript.push(line);
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      this.nonJson.push(line);
      return;
    }
    if (!ev || typeof ev !== "object") return;
    this.handleEvent(ev);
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
        const u = normUsage(usage);
        addUsage(this.turnUsage, u);
        const ctxTool = this.pendingResults.splice(0);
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
            tool: ctxTool.map((t) => t.tool).join(",") || undefined,
            result_size: ctxTool.reduce((a, t) => a + t.size, 0) || undefined,
          },
        });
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

  /** Authoritative run totals from the CLI's final result event. */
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
    // agy fallback: the last line that parses as an object with structured_output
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
