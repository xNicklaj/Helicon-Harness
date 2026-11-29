import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPresetArgv, PresetError, runPreset, tokenize } from "../src/index.js";
import { tmp } from "./helpers.js";

describe("presets", () => {
  it("tokenizes like a shell without expansion", () => {
    expect(tokenize(`UnrealEditor-Cmd "{project}" -ExecCmds="Automation RunTests {filter};Quit" -unattended`)).toEqual([
      "UnrealEditor-Cmd",
      "{project}",
      "-ExecCmds=Automation RunTests {filter};Quit",
      "-unattended",
    ]);
    expect(tokenize("echo '$HOME' \"a b\" c\\ d")).toEqual(["echo", "$HOME", "a b", "c d"]);
  });

  it("validates params and never interpolates into a shell", () => {
    const p = { run: `tool -ExecCmds="RunTests {filter};Quit"`, params: { filter: { pattern: "^[A-Za-z0-9_.]+$" } } };
    expect(buildPresetArgv("t", p, { filter: "My.Tests" })).toEqual(["tool", "-ExecCmds=RunTests My.Tests;Quit"]);
    expect(() => buildPresetArgv("t", p, { filter: "x; rm -rf /" })).toThrow(PresetError);
    expect(() => buildPresetArgv("t", p, { other: "x" })).toThrow(/unknown param/);
    expect(() => buildPresetArgv("t", p, {})).toThrow(/missing param/);
  });

  it("runs npm, which is a .cmd file on Windows", async () => {
    const r = await runPreset("v", { run: "npm --version" }, {}, { cwd: tmp() });
    expect(r.exit_code).toBe(0);
    expect(r.output.trim()).toMatch(/^\d+\./);
  });

  it.runIf(process.platform === "win32")("rejects params cmd.exe could reinterpret", () => {
    const p = { run: "npm run {script}", params: { script: {} } };
    for (const bad of ["a&calc", "a|b", "%PATH%", 'a"b']) expect(() => buildPresetArgv("t", p, { script: bad })).toThrow(/shell characters/);
  });

  it("cancel stops everything a preset started, also when cancelled before it begins", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pid");
    writeFileSync(join(dir, "slow.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("pid", String(process.pid)); setTimeout(() => {}, 120_000);'); // outlives the test timeout: a cancel that fails can't pass
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { slow: "node slow.mjs" } }));
    const slow = (signal: AbortSignal) => runPreset("slow", { run: "npm run slow" }, {}, { cwd: dir, signal });
    const stop = new AbortController();
    const running = slow(stop.signal);
    while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) await new Promise((r) => setTimeout(r, 100));
    stop.abort();
    await running; // only returns once the grandchild has let go of the output pipes
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expect.poll(() => { try { return process.kill(pid, 0); } catch { return false; } }).toBe(false);
    expect((await slow(stop.signal)).duration_ms).toBeLessThan(30_000);
  }, 60_000);

  it("runs a preset and captures exit code and output", async () => {
    const r = await runPreset("echo", { run: "node -e \"console.log('hi'); process.exit(3)\"" }, {}, { cwd: tmp() });
    expect(r.exit_code).toBe(3);
    expect(r.output.trim()).toBe("hi");
    const missing = await runPreset("x", { run: "definitely-not-a-binary-xyz" }, {}, { cwd: tmp() });
    expect(missing.exit_code).toBe(127);
  });
});
