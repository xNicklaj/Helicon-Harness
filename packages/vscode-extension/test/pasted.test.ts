import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_PASTED_BYTES, describeAttachment, discardPasted, prunePasted, savePasted } from "../src/pasted.js";

const tmp = () => mkdtempSync(join(tmpdir(), "hh-paste-"));
const bytes = (head: string, size = 32) => {
  const b = new Uint8Array(size);
  b.set(Buffer.from(head, "latin1"));
  return b;
};
const PNG = "\x89PNG\r\n\x1a\n";

describe("pasted images", () => {
  it("saves each supported type under a generated name", () => {
    const dir = join(tmp(), "pasted");
    for (const [head, ext] of [[PNG, "png"], ["\xff\xd8\xff", "jpg"], ["GIF89a", "gif"], ["RIFF1234WEBP", "webp"]] as const) {
      const data = bytes(head);
      const path = savePasted(dir, data);
      expect(dirname(path)).toBe(dir);
      expect(path.endsWith(`.${ext}`)).toBe(true);
      expect(new Uint8Array(readFileSync(path))).toEqual(data);
    }
  });

  it("rejects other content, oversize images and non-binary data, writing nothing", () => {
    const dir = join(tmp(), "pasted");
    expect(() => savePasted(dir, bytes("<svg onload=alert(1)>"))).toThrow(/only PNG/);
    expect(() => savePasted(dir, bytes("RIFF1234WAVE"))).toThrow(/only PNG/);
    expect(() => savePasted(dir, bytes(PNG, MAX_PASTED_BYTES + 1))).toThrow(/larger than 10 MB/);
    expect(() => savePasted(dir, { 0: 137, length: 1 })).toThrow(/could not be read/);
    expect(existsSync(dir)).toBe(false);
  });

  it("deletes only files inside its own folder", () => {
    const root = tmp();
    const dir = join(root, "pasted");
    const mine = savePasted(dir, bytes(PNG));
    const theirs = join(root, "screenshot.png");
    writeFileSync(theirs, "keep");
    discardPasted(dir, theirs);
    discardPasted(dir, join(dir, "..", "screenshot.png"));
    expect(existsSync(theirs)).toBe(true);
    discardPasted(dir, mine);
    expect(existsSync(mine)).toBe(false);
    discardPasted(dir, mine); // already gone
  });

  it("describes an attachment: short name, and a preview only for image content", () => {
    const root = tmp();
    const dir = join(root, "pasted");
    const pasted = savePasted(dir, bytes("\xff\xd8\xff"));
    expect(describeAttachment(dir, pasted)).toEqual({ path: pasted, name: "image.jpg", preview: `data:image/jpeg;base64,${readFileSync(pasted).toString("base64")}` });
    const notes = join(root, "notes.png"); // the name claims an image, the content is not one
    writeFileSync(notes, "hello");
    expect(describeAttachment(dir, notes)).toEqual({ path: notes, name: "notes.png" });
    const missing = join(root, "gone.txt");
    expect(describeAttachment(dir, missing)).toEqual({ path: missing, name: "gone.txt" });
  });

  it("prunes only files older than a day", () => {
    const dir = join(tmp(), "pasted");
    const old = savePasted(dir, bytes(PNG));
    const fresh = savePasted(dir, bytes(PNG));
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(old, twoDaysAgo, twoDaysAgo);
    prunePasted(dir);
    expect([existsSync(old), existsSync(fresh)]).toEqual([false, true]);
    prunePasted(join(dir, "missing")); // no folder yet
  });
});
