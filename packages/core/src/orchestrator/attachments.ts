import fs from "node:fs";
import path from "node:path";

export const MAX_INLINE_FILE_BYTES = 64 * 1024;
export const MAX_INLINE_TOTAL_BYTES = 128 * 1024;

export interface AttachmentEntry {
  original: string;
  staged?: string;
  text?: string;
  error?: string;
}

export function stageAttachments(paths: string[], opts: { projectRoot: string; destDir: string }): AttachmentEntry[] {
  const used = new Set<string>();
  let inlined = 0;
  return paths.map((original) => {
    try {
      const src = path.resolve(opts.projectRoot, original);
      const buf = fs.readFileSync(src);
      let name = path.basename(src);
      for (let i = 1; used.has(name.toLowerCase()) || fs.existsSync(path.join(opts.destDir, name)); i++) {
        const ext = path.extname(src);
        name = `${path.basename(src, ext)}-${i}${ext}`;
      }
      used.add(name.toLowerCase());
      fs.mkdirSync(opts.destDir, { recursive: true });
      const staged = path.resolve(opts.destDir, name);
      fs.writeFileSync(staged, buf);
      const entry: AttachmentEntry = { original, staged };
      if (buf.length <= MAX_INLINE_FILE_BYTES && inlined + buf.length <= MAX_INLINE_TOTAL_BYTES && !buf.includes(0)) {
        try {
          entry.text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
          inlined += buf.length;
        } catch { /* not UTF-8: staged path only */ }
      }
      return entry;
    } catch (e) {
      return { original, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

export function renderAttachments(entries: AttachmentEntry[]): string {
  const lines = entries.map((e) => {
    if (e.error !== undefined) return `- ${e.original} (unreadable: ${e.error})`;
    if (e.text !== undefined) return `--- ${e.original} ---\n${e.text}\n--- end ${e.original} ---`;
    return `- ${e.original} -> ${e.staged}`;
  });
  return `Attached files (read them as context):\n${lines.join("\n")}`;
}
