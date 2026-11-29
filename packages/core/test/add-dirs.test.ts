import { describe, expect, it } from "vitest";
import { AgyRunner, BUILTIN_DEFAULTS, ClaudeRunner, createHarness, DEFAULT_AGY_FLAVOR, EventBus, workerResultSchema, type RunRequest } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

const model = BUILTIN_DEFAULTS.models[1]!;
const gem = BUILTIN_DEFAULTS.models.find((m) => m.id === "gemini-4-hydrogen")!;

function req(over: Partial<RunRequest> = {}): RunRequest {
  return {
    role: "worker", model, effort: "medium", cwd: tmp(), systemPrompt: "", prompt: "p",
    schema: workerResultSchema, tools: [], allowedTools: [], disallowedTools: [], mcpServers: {},
    ids: {}, dims: {}, wallMs: 1000, inactivityMs: 1000, graceMs: 100, ...over,
  };
}

const pairs = (argv: string[], flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));

describe("addDirs", () => {
  it("claude emits --add-dir per entry, none when empty/undefined", () => {
    const r = new ClaudeRunner(new EventBus(), { binary: "claude" });
    expect(pairs(r.buildArgs(req({ addDirs: ["/a", "/b c"] })), "--add-dir")).toEqual(["/a", "/b c"]);
    expect(r.buildArgs(req({ addDirs: [] }))).not.toContain("--add-dir");
    expect(r.buildArgs(req())).not.toContain("--add-dir");
  });

  it("agy emits flavor.addDirFlag per entry, none when empty/undefined", () => {
    const build = (r: AgyRunner, q: RunRequest) => r["build"](q).args;
    const r = new AgyRunner(new EventBus(), { binary: "agy" });
    expect(pairs(build(r, req({ model: gem, addDirs: ["/a", "/b"] })), "--add-dir")).toEqual(["/a", "/b"]);
    expect(build(r, req({ model: gem, addDirs: [] }))).not.toContain("--add-dir");
    expect(build(r, req({ model: gem }))).not.toContain("--add-dir");
    const custom = new AgyRunner(new EventBus(), { binary: "agy" }, { ...DEFAULT_AGY_FLAVOR, addDirFlag: "--include-directory" });
    const args = build(custom, req({ model: gem, addDirs: ["/x"] }));
    expect(pairs(args, "--include-directory")).toEqual(["/x"]);
    expect(args).not.toContain("--add-dir");
  });

  it("RoleInvoker forwards addDirs to the runner", async () => {
    const f = fakeClis({ router: [{ complexity: "normal", planning_tier: "frontier", rationale: "x" }] });
    const h = createHarness({ projectRoot: makeRepo({ "README.md": "x\n" }), home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
    const dir = tmp();
    const r = await h.orchestrator.invoker.invoke({ role: "router", schema: "route", prompt: "hi", cwd: tmp(), addDirs: [dir], envKind: "throwaway", ids: {} });
    expect(r.ok).toBe(true);
    expect(pairs(f.calls()[0]!.argv, "--add-dir")).toEqual([dir]);
    h.close();
  });
});
