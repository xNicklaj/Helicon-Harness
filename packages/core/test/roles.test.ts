import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAgyModels, validateConfig, BUILTIN_DEFAULTS, buildLadder, ConfigError, familyOf, loadConfig, resolveRole } from "../src/index.js";
import { tmp } from "./helpers.js";

const cfg = BUILTIN_DEFAULTS;

describe("roles", () => {
  it("family is determined by the model, not the CLI", () => {
    expect(familyOf(cfg, "claude-opus-5-5", "agy")).toBe("claude");
    expect(familyOf(cfg, "gemini-4-carbon")).toBe("gemini");
  });

  it("reviewers always come from the other family, fallbacks included", () => {
    const r = resolveRole(cfg, "reviewer", { authors: ["claude"] });
    expect(r.chain.length).toBeGreaterThan(0);
    expect(r.chain.every((m) => m.family === "gemini")).toBe(true);
    const r2 = resolveRole({ ...cfg, roles: { ...cfg.roles, reviewer: { ...cfg.roles.reviewer!, fallbacks: ["sonnet@claude", "gemini-4-argon@agy"] } } }, "reviewer", { authors: ["claude"] });
    expect(r2.chain.map((m) => m.id)).toEqual(["gemini-4-carbon", "gemini-4-argon"]);
  });

  it("a pinned same-family reviewer is a config error", () => {
    const bad = { ...cfg, roles: { ...cfg.roles, reviewer: { ...cfg.roles.reviewer!, model: "sonnet", tier: undefined } } };
    expect(() => resolveRole(bad, "reviewer", { authors: ["claude"] })).toThrow(ConfigError);
  });

  it("mixed authorship gets a frontier reviewer at high effort", () => {
    const r = resolveRole(cfg, "reviewer", { authors: ["claude", "gemini"] });
    expect(r.mixedAuthorship).toBe(true);
    expect(r.tier).toBe("frontier");
    expect(r.effort).toBe("high");
  });

  it("opus via agy is a claude-family fallback for claude workers", () => {
    const c = { ...cfg, roles: { ...cfg.roles, planner: { ...cfg.roles.planner!, fallbacks: ["claude-opus-5-5@agy", "gemini-4-argon@agy"] } } };
    const r = resolveRole(c, "planner");
    expect(r.chain.map((m) => `${m.id}@${m.cli}`)).toEqual(["opus@claude", "claude-opus-5-5@agy"]);
  });

  it("builds the default escalation ladder", () => {
    const steps = buildLadder(cfg, { tier: "fast", family: "claude", effort: "medium" });
    expect(steps.map((s) => `${s.family}/${s.tier}/${s.effort}`)).toEqual([
      "claude/fast/medium",
      "claude/fast/high",
      "claude/strong/medium",
      "claude/strong/high",
      "claude/frontier/medium",
      "claude/frontier/high",
      "gemini/frontier/high",
    ]);
    expect(steps.at(-1)!.reason).toBe("switch_family");
    const fromStrong = buildLadder({ ...cfg, escalation: { ...cfg.escalation, retries_per_rung: 0, switch_family_at_top: false } }, { tier: "strong", family: "gemini", effort: "low" });
    expect(fromStrong.map((s) => s.tier)).toEqual(["strong", "frontier"]);
  });

  it("merges override layers and records provenance", () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(home, ".harness"), { recursive: true });
    writeFileSync(join(home, ".harness/roles.yaml"), "roles:\n  worker:\n    effort: high\naccounts:\n  claude:\n    max_concurrency: 1\n");
    mkdirSync(join(proj, ".harness/roles"), { recursive: true });
    writeFileSync(join(proj, ".harness/roles/reviewer.yaml"), "name: reviewer\ncli: claude\ntools: [Read]\n");
    const l = loadConfig({ home, projectRoot: proj, runOverride: { roles: { worker: { tier: "frontier" } } } });
    expect(l.config.roles.worker!.effort).toBe("high");
    expect(l.provenance["roles.worker.effort"]).toBe("global");
    expect(l.config.roles.reviewer!.tools).toEqual(["Read"]);
    expect(l.provenance["roles.reviewer.tools"]).toBe("project");
    expect(l.provenance["roles.worker.tier"]).toBe("run");
    expect(l.provenance["roles.planner.tier"]).toBe("builtin");
    expect(l.config.accounts.claude.max_concurrency).toBe(1);
    expect(l.config.accounts.claude.backoff_initial_s).toBe(60);
  });
});

describe("validation and model discovery", () => {
  it("parses agy model listings", () => {
    expect(parseAgyModels("Available models:\n  gemini-4-argon (default)\n  gemini-4-hydrogen-xhigh\n  claude-opus-5-5\n")).toEqual(["gemini-4-argon", "gemini-4-hydrogen-xhigh", "claude-opus-5-5"]);
    expect(parseAgyModels(JSON.stringify([{ id: "gemini-4-carbon" }]))).toEqual(["gemini-4-carbon"]);
  });

  it("flags chains with no usable model and paused accounts", () => {
    const issues = validateConfig(BUILTIN_DEFAULTS, { available: { claude: ["opus", "sonnet", "haiku"], agy: [] }, paused: ["claude"] });
    expect(issues.some((i) => i.level === "error" && i.path === "roles.scanner")).toBe(true);
    expect(issues.some((i) => i.level === "error" && i.path.startsWith("roles.reviewer (reviewing claude)"))).toBe(true);
    expect(issues.some((i) => i.level === "warning" && i.path === "roles.planner")).toBe(true);
    expect(validateConfig(BUILTIN_DEFAULTS).filter((i) => i.level === "error")).toEqual([]);
  });
});
