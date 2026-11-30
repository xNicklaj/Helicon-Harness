import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpStdioClient, deleteScopedPath, harnessMcpEntry, type McpSpec } from "../src/index.js";
import { tmp } from "./helpers.js";

describe("harness-mcp", () => {
  it("exposes only allowed presets over stdio MCP and logs calls", async () => {
    const dir = tmp();
    const events = join(dir, "events.jsonl");
    const spec: McpSpec = {
      presets: { hello: { run: "node -e \"console.log('hello', process.argv[1])\" {who}", params: { who: { pattern: "^[a-z]+$" } } } },
      cwd: dir,
      events_file: events,
      role: "worker",
    };
    // An editor session may point this at a bundled server; the test needs this checkout's build.
    delete process.env.HELICON_HARNESS_MCP;
    const c = new McpStdioClient({ command: process.execPath, args: [harnessMcpEntry()], env: { HARNESS_MCP_SPEC: JSON.stringify(spec) } });
    await c.connect();
    expect(await c.listTools()).toEqual(["run_preset", "report_progress"]);
    const ok = await c.callTool("run_preset", { name: "hello", params: { who: "world" } });
    expect(ok.isError).toBe(false);
    expect(JSON.stringify(ok.content)).toContain("hello world");
    const bad = await c.callTool("run_preset", { name: "hello", params: { who: "x; id" } });
    expect(bad.isError).toBe(true);
    const denied = await c.callTool("run_preset", { name: "rm" });
    expect(JSON.stringify(denied.content)).toContain("not allowed");
    await c.callTool("report_progress", { message: "halfway" });
    c.close();
    const logged = readFileSync(events, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(logged.map((l) => l.type)).toEqual(["preset.ran", "preset.denied", "preset.denied", "progress"]);
    const ran = logged[0];
    expect(new Date(ran.started_at).toISOString()).toBe(ran.started_at);
    expect(Date.parse(ran.started_at)).toBeLessThanOrEqual(Date.parse(ran.ts));
  });

  it("delete_file removes files/dirs only inside cwd and blocks escapes, .git, and symlink traversal", async () => {
    const parent = tmp();
    const proj = join(parent, "proj1");
    const outside = join(parent, "desktop");
    const siblingPrefix = join(parent, "proj1-other");
    mkdirSync(join(proj, "docs", "gap-report"), { recursive: true });
    mkdirSync(join(proj, ".git"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(siblingPrefix, { recursive: true });
    writeFileSync(join(proj, "docs", "a.md"), "a");
    writeFileSync(join(proj, "docs", "gap-report", "01.md"), "1");
    writeFileSync(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(outside, "secret.txt"), "keep");
    writeFileSync(join(siblingPrefix, "other.txt"), "keep");
    symlinkSync(outside, join(proj, "escape-link"), process.platform === "win32" ? "junction" : "dir");

    // Disabled by default (read-only roles)
    const roSpec: McpSpec = { presets: {}, cwd: proj, role: "reviewer" };
    delete process.env.HELICON_HARNESS_MCP;
    const ro = new McpStdioClient({ command: process.execPath, args: [harnessMcpEntry()], env: { HARNESS_MCP_SPEC: JSON.stringify(roSpec) } });
    await ro.connect();
    expect(await ro.listTools()).toEqual(["report_progress"]);
    expect((await ro.callTool("delete_file", { path: "docs/a.md" })).isError).toBe(true);
    ro.close();
    expect(existsSync(join(proj, "docs", "a.md"))).toBe(true);

    // Enabled for writable roles
    const events = join(parent, "del-events.jsonl");
    const rwSpec: McpSpec = { presets: {}, cwd: proj, events_file: events, role: "worker", allow_delete: true };
    const rw = new McpStdioClient({ command: process.execPath, args: [harnessMcpEntry()], env: { HARNESS_MCP_SPEC: JSON.stringify(rwSpec) } });
    await rw.connect();
    expect(await rw.listTools()).toEqual(["delete_file", "report_progress"]);

    // Allowed: file inside proj1
    expect((await rw.callTool("delete_file", { path: "docs/a.md" })).isError).toBe(false);
    expect(existsSync(join(proj, "docs", "a.md"))).toBe(false);

    // Non-empty dir needs recursive: true
    expect((await rw.callTool("delete_file", { path: "docs/gap-report" })).isError).toBe(true);
    expect((await rw.callTool("delete_file", { path: "docs/gap-report", recursive: true })).isError).toBe(false);
    expect(existsSync(join(proj, "docs", "gap-report"))).toBe(false);

    // Blocked escapes: parent traversal, absolute outside path, sibling prefix, root itself, .git, symlink parent
    for (const bad of ["../desktop/secret.txt", join(outside, "secret.txt"), join(siblingPrefix, "other.txt"), ".", ".git", ".git/HEAD", "escape-link/secret.txt"]) {
      const r = await rw.callTool("delete_file", { path: bad, recursive: true });
      expect(r.isError, `expected ${bad} to be rejected`).toBe(true);
    }
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
    expect(existsSync(join(siblingPrefix, "other.txt"))).toBe(true);
    expect(existsSync(join(proj, ".git", "HEAD"))).toBe(true);

    // Deleting the symlink itself unlinks only the link, never the target outside cwd
    expect((await rw.callTool("delete_file", { path: "escape-link", recursive: true })).isError).toBe(false);
    expect(existsSync(join(proj, "escape-link"))).toBe(false);
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
    rw.close();

    // Direct helper check on empty path
    expect(() => deleteScopedPath(proj, "")).toThrow(/non-empty/);
  });
});
