import { join } from "node:path";
import type { EventBus } from "../events/bus.js";
import { HistoryLog } from "./log.js";
import { HistoryIndex } from "./index-db.js";
import type { Redactor } from "./redact.js";

/** Events that are display-only noise and are not persisted. */
const EPHEMERAL = new Set<string>(["agent.live"]);

/**
 * Persists every event on the bus (the event stream *is* the history).
 * The SQLite index is optional and kept in sync on every append.
 */
export class HistoryRecorder {
  readonly log: HistoryLog;
  index?: HistoryIndex;
  private unsub: () => void;

  constructor(bus: EventBus, dir: string, opts: { redactor?: Redactor; index?: boolean } = {}) {
    this.log = new HistoryLog(dir, opts.redactor);
    if (opts.index !== false) {
      try {
        this.index = new HistoryIndex(join(dir, "index.sqlite"));
        this.index.sync(this.log.entries());
        this.log.onAppend((e) => this.index?.add(e));
      } catch {
        this.index = undefined; // node:sqlite unavailable: JSONL alone is still the source of truth
      }
    }
    this.unsub = bus.subscribe((e) => {
      if (!EPHEMERAL.has(e.type)) this.log.append(e);
    });
  }

  close(): void {
    this.unsub();
    this.index?.close();
  }
}
