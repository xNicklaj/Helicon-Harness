import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_INLINE_FILE_BYTES, renderAttachments, stageAttachments } from "../src/orchestrator/attachments.js";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "att-"));
  return { root, destDir: path.join(root, "out", "staged") };
}

describe("stageAttachments", () => {
  it("copies and inlines small text; relative paths resolve against projectRoot", () => {
    const { root, destDir } = setup();
    fs.writeFileSync(path.join(root, "a.txt"), "hello world");
    const e = stageAttachments(["a.txt"], { projectRoot: root, destDir });
    expect(fs.readFileSync(path.join(destDir, "a.txt"), "utf8")).toBe("hello world");
    const r = renderAttachments(e);
    expect(r).toContain("Attached files (read them as context):");
    expect(r).toContain("a.txt");
    expect(r).toContain("hello world");
  });

  it("lists binary and oversized files by staged path only; absolute outside paths work", () => {
    const { root, destDir } = setup();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    fs.writeFileSync(path.join(outside, "b.bin"), Buffer.from([1, 0, 2]));
    fs.writeFileSync(path.join(outside, "big.txt"), "x".repeat(MAX_INLINE_FILE_BYTES + 1));
    const e = stageAttachments([path.join(outside, "b.bin"), path.join(outside, "big.txt")], { projectRoot: root, destDir });
    const r = renderAttachments(e);
    expect(e.every((x) => x.text === undefined)).toBe(true);
    expect(r).toContain(`${path.join(outside, "b.bin")} -> ${path.resolve(destDir, "b.bin")}`);
    expect(r).toContain(`${path.join(outside, "big.txt")} -> ${path.resolve(destDir, "big.txt")}`);
  });

  it("falls back to path-only once the total budget is spent", () => {
    const { root, destDir } = setup();
    const names = ["1", "2", "3", "4"].map((n) => `f${n}.txt`);
    for (const n of names) fs.writeFileSync(path.join(root, n), "y".repeat(50 * 1024));
    const e = stageAttachments(names, { projectRoot: root, destDir });
    expect(e.map((x) => x.text !== undefined)).toEqual([true, true, false, false]);
    expect(renderAttachments(e)).toContain(`- f3.txt -> ${path.resolve(destDir, "f3.txt")}`);
  });

  it("reports missing files without throwing or creating destDir", () => {
    const { root, destDir } = setup();
    const e = stageAttachments(["nope.txt"], { projectRoot: root, destDir });
    expect(e[0].error).toBeTruthy();
    expect(renderAttachments(e)).toContain("unreadable");
    expect(fs.existsSync(destDir)).toBe(false);
  });

  it("keeps same-basename files under distinct staged names", () => {
    const { root, destDir } = setup();
    fs.mkdirSync(path.join(root, "x"));
    fs.mkdirSync(path.join(root, "y"));
    fs.writeFileSync(path.join(root, "x", "n.bin"), Buffer.from([0, 1]));
    fs.writeFileSync(path.join(root, "y", "n.bin"), Buffer.from([0, 2]));
    const e = stageAttachments([path.join("x", "n.bin"), path.join("y", "n.bin")], { projectRoot: root, destDir });
    expect(e[0].staged).not.toBe(e[1].staged);
    const r = renderAttachments(e);
    expect(r).toContain(`${path.join("x", "n.bin")} -> ${e[0].staged}`);
    expect(r).toContain(`${path.join("y", "n.bin")} -> ${e[1].staged}`);
  });
});
