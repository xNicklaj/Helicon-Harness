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

  it("runs a preset and captures exit code and output", async () => {
    const r = await runPreset("echo", { run: "sh -c 'echo hi; exit 3'" }, {}, { cwd: tmp() });
    expect(r.exit_code).toBe(3);
    expect(r.output.trim()).toBe("hi");
    const missing = await runPreset("x", { run: "definitely-not-a-binary-xyz" }, {}, { cwd: tmp() });
    expect(missing.exit_code).toBe(127);
  });
});
