import { appendFileSync, existsSync, mkdirSync, readFileSync, openSync, closeSync, fsyncSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256 } from "../util/hash.js";
import type { HarnessEvent } from "../events/types.js";
import { Redactor, type RedactionHit } from "./redact.js";
import { BlobStore } from "./blobs.js";

export interface LogEntry extends HarnessEvent {
  seq: number;
  prev_hash: string;
  hash: string;
  redactions?: RedactionHit[];
}

const GENESIS = "sha256:" + "0".repeat(64);

/**
 * One append-only, hash-chained JSONL log per project (§7a Storage).
 * Entries are redacted before they are written and never rewritten.
 */
export class HistoryLog {
  readonly file: string;
  readonly blobs: BlobStore;
  private seq = 0;
  private lastHash = GENESIS;
  private appendListeners = new Set<(e: LogEntry) => void>();

  constructor(
    readonly dir: string,
    readonly redactor = new Redactor(),
  ) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "events.jsonl");
    this.blobs = new BlobStore(join(dir, "blobs"));
    if (existsSync(this.file)) {
      const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
      const last = lines.at(-1);
      if (last) {
        const e = JSON.parse(last) as LogEntry;
        this.seq = e.seq;
        this.lastHash = e.hash;
      }
    }
  }

  onAppend(fn: (e: LogEntry) => void): () => void {
    this.appendListeners.add(fn);
    return () => this.appendListeners.delete(fn);
  }

  append(e: HarnessEvent): LogEntry {
    const { value, hits } = this.redactor.redact(e);
    const body: Omit<LogEntry, "hash"> = {
      ...value,
      seq: this.seq + 1,
      prev_hash: this.lastHash,
      ...(hits.length ? { redactions: hits } : {}),
    };
    const hash = sha256(canonicalJson(body));
    const entry = { ...body, hash } as LogEntry;
    const fd = openSync(this.file, "a");
    try {
      appendFileSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.seq = entry.seq;
    this.lastHash = hash;
    for (const l of this.appendListeners) l(entry);
    return entry;
  }

  /** Stores a large artifact (redacted first) and returns its hash. */
  putBlob(content: string): string {
    const hits = new Map<string, number>();
    return this.blobs.put(this.redactor.redactString(content, hits));
  }

  *entries(): Generator<LogEntry> {
    if (!existsSync(this.file)) return;
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (line) yield JSON.parse(line) as LogEntry;
    }
  }

  /** Verifies the whole hash chain. Any edit or deletion is detected. */
  verify(): { ok: true; count: number } | { ok: false; seq: number; reason: string } {
    let prev = GENESIS;
    let expectSeq = 1;
    let count = 0;
    for (const e of this.entries()) {
      if (e.seq !== expectSeq) return { ok: false, seq: e.seq, reason: `expected seq ${expectSeq}` };
      if (e.prev_hash !== prev) return { ok: false, seq: e.seq, reason: "prev_hash mismatch" };
      const { hash, ...body } = e;
      if (sha256(canonicalJson(body)) !== hash) return { ok: false, seq: e.seq, reason: "hash mismatch" };
      prev = hash;
      expectSeq++;
      count++;
    }
    return { ok: true, count };
  }

  get lastSeq(): number {
    return this.seq;
  }
}
