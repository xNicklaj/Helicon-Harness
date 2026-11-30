import type { HarnessEvent } from "@helicon/core";
import { esc, markdown } from "./render.js";

/**
 * What each agent is doing, built from `agent.live` events and kept in memory
 * only. All model and tool text is escaped here (`esc`, `markdown`).
 */

export const MAX_STEPS = 100;
export const MAX_TEXT = 6000;
const MAX_AGENTS = 50;

interface Step {
  kind: "text" | "thinking" | "tool";
  text: string;
  tool?: string;
  output?: string;
  error?: boolean;
}

interface Agent {
  info: Record<string, unknown>;
  task?: string;
  since: number;
  end?: number;
  status?: string;
  context?: number;
  steps: Map<string, Step>;
  count: number;
  /** Changes not yet sent to the screen. */
  changed: Set<string>;
  dropped: string[];
  dirty: boolean;
}

/** A persona's newest invocation, or its newest running one while any is running. */
export interface LatestRun {
  model: string;
  effort?: string;
  running: boolean;
  status?: string;
  /** Tokens in its context at the latest turn; unset before the first one is counted. */
  context?: number;
}

export interface LiveBlock {
  agent: string;
  head: string;
  since: number;
  end?: number;
  steps: Array<{ id: string; html: string }>;
  dropped: string[];
}

function stepHtml(s: Step): string {
  if (s.kind === "text") return markdown(s.text);
  if (s.kind === "thinking") return `<div class="thinking">${markdown(s.text)}</div>`;
  const call = `<b>${esc(s.tool)}</b> <code>${esc(s.text)}</code>${s.error ? ' <span class="bad">failed</span>' : ""}`;
  return s.output ? `<details><summary>${call}</summary><pre><code>${esc(s.output)}</code></pre></details>` : `<div>${call}</div>`;
}

function block(id: string, a: Agent, steps: Iterable<string>, dropped: string[]): LiveBlock {
  const { persona, role, model, effort } = a.info;
  const icon = a.end === undefined ? "⟳" : a.status === "ok" ? "✓" : "✗";
  const meta = [role, model, effort, a.task, a.count ? `${a.count} step(s)` : "", a.status === "ok" ? "" : a.status];
  return {
    agent: id,
    head: `${icon} <span class="who">${esc(persona || role)}</span><span class="meta">${esc(meta.filter(Boolean).join(" · "))}</span>`,
    since: a.since,
    end: a.end,
    steps: [...steps].map((s) => ({ id: s, html: stepHtml(a.steps.get(s)!) })),
    dropped,
  };
}

export class LiveAgents {
  private agents = new Map<string, Agent>();

  /** True when the event starts a new block. */
  apply(e: HarnessEvent): boolean {
    const d = e.data as Record<string, any>;
    const key = String(d.agent);
    if (d.kind === "start") {
      this.agents.set(key, { info: d, task: e.task, since: Date.parse(e.ts), steps: new Map(), count: 0, changed: new Set(), dropped: [], dirty: false });
      // Oldest first; a running agent is never forgotten.
      for (const [id, a] of this.agents) if (this.agents.size > MAX_AGENTS && a.end !== undefined) this.agents.delete(id);
      return true;
    }
    const a = this.agents.get(key);
    if (!a) return false;
    if (d.kind === "end") {
      a.end = Date.parse(e.ts);
      a.status = String(d.status);
      a.dirty = true;
      return false;
    }
    if (d.kind === "context") {
      a.context = Number(d.tokens) || undefined;
      return false;
    }
    const id = String(d.id);
    let step = a.steps.get(id);
    if (d.kind === "output") {
      if (!step) return false;
      step.output = String(d.text);
      step.error = d.error === true;
    } else if (d.kind === "tool") {
      if (!step) step = this.add(a, id, { kind: "tool", text: "" });
      step.tool = String(d.tool);
      step.text = String(d.arg);
    } else if (d.kind === "text" || d.kind === "thinking") {
      step ??= this.add(a, id, { kind: d.kind, text: "" });
      const text = step.text + String(d.text);
      step.text = text.length > MAX_TEXT ? `…${text.slice(1 - MAX_TEXT)}` : text;
    } else return false;
    a.changed.add(id);
    a.dirty = true;
    return false;
  }

  private add(a: Agent, id: string, step: Step): Step {
    a.steps.set(id, step);
    a.count++;
    if (a.steps.size > MAX_STEPS) {
      const oldest = a.steps.keys().next().value!;
      a.steps.delete(oldest);
      a.changed.delete(oldest);
      a.dropped.push(oldest);
    }
    return step;
  }

  latest(): Map<string, LatestRun> {
    const out = new Map<string, LatestRun>();
    for (const a of this.agents.values()) {
      const { persona, model, effort } = a.info as Record<string, string | undefined>;
      const running = a.end === undefined;
      if (persona && model && (running || !out.get(persona)?.running)) out.set(persona, { model, effort, running, status: a.status, context: a.context });
    }
    return out;
  }

  /** The blocks that changed since the last call, with only their changed steps. */
  take(): LiveBlock[] {
    const out: LiveBlock[] = [];
    for (const [id, a] of this.agents) {
      if (!a.dirty) continue;
      out.push(block(id, a, a.changed, a.dropped));
      a.changed = new Set();
      a.dropped = [];
      a.dirty = false;
    }
    return out;
  }

  /** The whole block, for a screen that doesn't have it yet. */
  snapshot(id: string): LiveBlock | undefined {
    const a = this.agents.get(id);
    return a && block(id, a, a.steps.keys(), []);
  }
}
