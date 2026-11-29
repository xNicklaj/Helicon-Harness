import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

/** Images pasted into the request box: kept in the extension's storage, never in the project. */

export const MAX_PASTED_BYTES = 10 * 1024 * 1024;

const starts = (b: Uint8Array, text: string, at = 0) => [...text].every((c, i) => b[at + i] === c.charCodeAt(0));

/** The type comes from the content, never from what the webview claims. */
function imageType(b: Uint8Array): string | undefined {
  if (starts(b, "\x89PNG\r\n\x1a\n")) return "png";
  if (starts(b, "\xff\xd8\xff")) return "jpg";
  if (starts(b, "GIF87a") || starts(b, "GIF89a")) return "gif";
  if (starts(b, "RIFF") && starts(b, "WEBP", 8)) return "webp";
  return undefined;
}

/** Writes a pasted image under a generated name and returns its path; throws a message fit for the user. */
export function savePasted(dir: string, data: unknown): string {
  if (!(data instanceof Uint8Array)) throw new Error("the pasted image could not be read");
  if (data.byteLength > MAX_PASTED_BYTES) throw new Error("the pasted image is larger than 10 MB");
  const ext = imageType(data);
  if (!ext) throw new Error("only PNG, JPEG, GIF and WebP images can be pasted");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `pasted-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}.${ext}`);
  writeFileSync(path, data, { flag: "wx" });
  return path;
}

const isPasted = (dir: string, path: string) => dirname(resolve(path)) === resolve(dir);

/** What the request box shows for an attachment: a short name and, for an image, a preview. */
export function describeAttachment(dir: string, path: string): { path: string; name: string; preview?: string } {
  const name = isPasted(dir, path) ? `image${extname(path)}` : basename(path);
  try {
    if (statSync(path).size <= MAX_PASTED_BYTES) {
      const data = readFileSync(path);
      const type = imageType(data);
      if (type) return { path, name, preview: `data:image/${type === "jpg" ? "jpeg" : type};base64,${data.toString("base64")}` };
    }
  } catch {
    /* unreadable: show the name only; the run reports the file */
  }
  return { path, name };
}

/** Deletes a pasted file. Any path outside `dir` (a file the user attached) is left alone. */
export function discardPasted(dir: string, path: string): void {
  if (isPasted(dir, path)) rmSync(path, { force: true });
}

/** Removes files left behind by a reload or crash. The age limit spares another window's pending pastes. */
export function prunePasted(dir: string, now = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > 86_400_000) rmSync(path, { force: true });
    }
  } catch {
    /* best effort: no folder yet, or another window removed a file first */
  }
}
