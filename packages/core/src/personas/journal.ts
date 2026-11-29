import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventBus } from "../events/bus.js";
import type { HarnessEvent } from "../events/types.js";
import { sha256 } from "../util/hash.js";

export interface Lesson {
  id: string;
  text: string;
  status: "confirmed" | "unconfirmed" | "retracted";
  provenance: "reviewer_finding_fixed" | "user_rejection" | "failed_attempt" | "accepted_result";
  kind?: string;
  files: string[];
  /** Events the lesson was derived from (run/task/attempt/type). */
  events: Array<{ run?: string; task?: string; attempt?: number; type: string }>;
  created: string;
  updated: string;
}

interface RunEvents {
  events: HarnessEvent[];
}

/**
 * Mnemosyne's journals (§2b): per character, per project, derived from
 * history events only. Only `confirmed` lessons are ever injected.
 * Extraction is deterministic (zero tokens, nothing invented).
 */
export class Journals {
  private perRun = new Map<string, RunEvents>();
  private unsub?: () => void;

  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  attach(bus: EventBus): void {
    this.unsub?.();
    this.unsub = bus.subscribe((e) => {
      if (!e.run) return;
      if (!["review.verdict", "attempt.resolved", "attempt.started", "cli.spawned", "task.queued", "approval.denied"].includes(e.type)) return;
      // askUser denials are not feedback on the work.
      if (e.type === "approval.denied" && !["plan", "result"].includes(String(e.data?.kind))) return;
      let r = this.perRun.get(e.run);
      if (!r) this.perRun.set(e.run, (r = { events: [] }));
      r.events.push(e);
    });
  }

  private file(persona: string): string {
    return join(this.dir, `${persona.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  }

  read(persona: string): Lesson[] {
    const f = this.file(persona);
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Lesson[]) : [];
  }

  write(persona: string, lessons: Lesson[]): void {
    writeFileSync(this.file(persona), JSON.stringify(lessons, null, 2));
  }

  personas(): string[] {
    return readdirSync(this.dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  }

  /** Up to 3 confirmed lessons relevant to the task's files/kind. */
  linesFor(persona: string, q: { files?: string[]; kind?: string }, max = 3): string[] {
    const lessons = this.read(persona).filter((l) => l.status === "confirmed");
    const score = (l: Lesson) =>
      (q.kind && l.kind === q.kind ? 1 : 0) + (q.files ?? []).filter((f) => l.files.some((x) => x === f || f.startsWith(x.replace(/[^/]+$/, "")))).length * 2;
    return lessons
      .map((l) => ({ l, s: score(l) }))
      .filter((x) => x.s > 0 || !q.files?.length)
      .sort((a, b) => b.s - a.s || b.l.updated.localeCompare(a.l.updated))
      .slice(0, max)
      .map((x) => x.l.text);
  }

  /**
   * Called once per run end. Accepted run: findings whose fix was later
   * accepted become confirmed lessons (or promote matching unconfirmed ones).
   * Rejected run: everything derived is unconfirmed (plan-level poisoning);
   * the user's rejection feedback is a confirmed lesson.
   */
  recordRun(bus: EventBus, runId: string, outcome: "accepted" | "rejected", _ctx: unknown, userFeedback?: string): void {
    const evs = this.perRun.get(runId)?.events ?? [];
    this.perRun.delete(runId);
    const now = new Date().toISOString();
    const specs = new Map<string, { kind?: string; files: string[] }>();
    for (const e of evs) if (e.type === "task.queued") {
      const s = e.data.spec as { kind?: string; files_in_scope?: string[] };
      specs.set(String(e.task), { kind: s?.kind, files: s?.files_in_scope ?? [] });
    }
    const personaOf = new Map<string, string>(); // task#attempt -> persona of the worker
    for (const e of evs) if (e.type === "cli.spawned" && e.data.role === "worker" && e.data.persona) personaOf.set(`${e.task}#${e.attempt}`, String(e.data.persona));
    const accepted = new Set(evs.filter((e) => e.type === "attempt.resolved" && e.data.outcome === "accepted").map((e) => String(e.task)));

    const additions = new Map<string, Lesson[]>();
    const add = (persona: string, l: Omit<Lesson, "id" | "created" | "updated">) => {
      const list = additions.get(persona) ?? [];
      list.push({ ...l, id: sha256(l.text).slice(7, 19), created: now, updated: now });
      additions.set(persona, list);
    };
    for (const e of evs) {
      if (e.type !== "review.verdict" || e.data.verdict !== "reject") continue;
      const persona = personaOf.get(`${e.task}#${e.attempt}`);
      if (!persona) continue;
      const spec = specs.get(String(e.task));
      const fixed = accepted.has(String(e.task));
      for (const f of (e.data.findings as Array<{ severity: string; rationale: string; file?: string }>) ?? []) {
        if (f.severity !== "blocker") continue;
        add(persona, {
          text: `${spec?.kind ?? "task"}${f.file ? ` (${f.file})` : ""}: ${f.rationale}`.slice(0, 300),
          status: outcome === "accepted" && fixed ? "confirmed" : "unconfirmed",
          provenance: fixed ? "reviewer_finding_fixed" : "failed_attempt",
          kind: spec?.kind,
          files: f.file ? [f.file] : spec?.files ?? [],
          events: [{ run: runId, task: e.task, attempt: e.attempt, type: e.type }],
        });
      }
    }
    if (outcome === "rejected" && userFeedback) {
      add("studio", {
        text: `User rejected a run: ${userFeedback}`.slice(0, 300),
        status: "confirmed",
        provenance: "user_rejection",
        files: [],
        events: [{ run: runId, type: "approval.denied" }],
      });
    }
    for (const [persona, list] of additions) {
      const cur = this.read(persona);
      for (const l of list) {
        const ex = cur.find((c) => c.id === l.id);
        if (!ex) cur.push(l);
        else {
          ex.events.push(...l.events);
          ex.updated = now;
          if (ex.status === "unconfirmed" && l.status === "confirmed") ex.status = "confirmed"; // promoted by a later accepted run
        }
      }
      this.write(persona, cur);
      bus.emit({ type: "journal.updated", run: runId, data: { persona, added: list.length, outcome } });
    }
  }

  /** User edits: delete or retract a lesson (kept in history, removed from injection). */
  retract(persona: string, id: string): boolean {
    const cur = this.read(persona);
    const l = cur.find((x) => x.id === id);
    if (!l) return false;
    l.status = "retracted";
    l.updated = new Date().toISOString();
    this.write(persona, cur);
    return true;
  }
}
