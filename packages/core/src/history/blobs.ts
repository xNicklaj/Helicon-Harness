import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { join } from "node:path";
import { sha256 } from "../util/hash.js";

/** Content-addressed blob store for transcripts, diffs and screenshots. */
export class BlobStore {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private pathFor(hash: string): string {
    const hex = hash.replace(/^sha256:/, "");
    return join(this.dir, hex.slice(0, 2), hex.slice(2));
  }

  put(content: string | Buffer): string {
    const hash = sha256(content);
    const p = this.pathFor(hash);
    if (!existsSync(p) && !existsSync(p + ".gz")) {
      mkdirSync(join(p, ".."), { recursive: true });
      const tmp = p + ".tmp" + process.pid;
      writeFileSync(tmp, content);
      renameSync(tmp, p);
    }
    return hash;
  }

  has(hash: string): boolean {
    const p = this.pathFor(hash);
    return existsSync(p) || existsSync(p + ".gz");
  }

  get(hash: string): Buffer | undefined {
    const p = this.pathFor(hash);
    if (existsSync(p)) return readFileSync(p);
    if (existsSync(p + ".gz")) return gunzipSync(readFileSync(p + ".gz"));
    return undefined;
  }

  /** Retention: compress blobs older than `days`; returns how many were compressed. */
  compressOlderThan(days: number, now = Date.now()): number {
    let n = 0;
    for (const p of this.files()) {
      if (p.endsWith(".gz")) continue;
      if (now - statSync(p).mtimeMs > days * 86400_000) {
        writeFileSync(p + ".gz", gzipSync(readFileSync(p)));
        unlinkSync(p);
        n++;
      }
    }
    return n;
  }

  /** Retention: prune oldest blobs until total size <= capBytes. Events and hashes stay. */
  pruneToCap(capBytes: number): string[] {
    const files = this.files().map((p) => ({ p, s: statSync(p) }));
    let total = files.reduce((a, f) => a + f.s.size, 0);
    files.sort((a, b) => a.s.mtimeMs - b.s.mtimeMs);
    const pruned: string[] = [];
    for (const f of files) {
      if (total <= capBytes) break;
      unlinkSync(f.p);
      total -= f.s.size;
      const rel = f.p.slice(this.dir.length + 1).replace(/[\\/]/, "").replace(/\.gz$/, "");
      pruned.push("sha256:" + rel);
    }
    return pruned;
  }

  private files(): string[] {
    const out: string[] = [];
    if (!existsSync(this.dir)) return out;
    for (const d of readdirSync(this.dir)) {
      const sub = join(this.dir, d);
      if (!statSync(sub).isDirectory()) continue;
      for (const f of readdirSync(sub)) if (!f.includes(".tmp")) out.push(join(sub, f));
    }
    return out;
  }
}
