import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpStdioClient, harnessMcpEntry, type McpSpec } from "../src/index.js";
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
});
