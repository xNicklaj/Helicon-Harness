import type { CliName, Family } from "../schemas/index.js";
import { buildLadder, ConfigError, FAMILIES, resolveRole } from "./resolve.js";
import type { HarnessConfig } from "./types.js";
import { isApiKeyVar } from "../runners/env.js";

export interface ValidationIssue {
  level: "error" | "warning";
  path: string;
  message: string;
}

/**
 * Pre-run validation (§2a Roles panel): chains with no usable model, paused
 * quotas, rule violations. `available` = model ids per CLI the accounts can
 * actually use (e.g. from `agy models`); omitted = assume all.
 */
export function validateConfig(
  cfg: HarnessConfig,
  opts: { available?: Partial<Record<CliName, string[]>>; paused?: CliName[] } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const usable = (id: string, cli: CliName) => !opts.available?.[cli] || opts.available[cli]!.includes(id);
  for (const m of cfg.models) {
    if (!usable(m.id, m.cli)) issues.push({ level: "warning", path: `models.${m.id}@${m.cli}`, message: `${m.label} is not offered by your ${m.cli} account` });
  }
  for (const [role, rc] of Object.entries(cfg.roles)) {
    const isReview = rc.family === "other";
    const authorSets: Family[][] = isReview ? FAMILIES.map((f) => [f]) : [[]];
    for (const authors of authorSets) {
      try {
        const r = resolveRole(cfg, role, isReview ? { authors } : {});
        const live = r.chain.filter((m) => usable(m.id, m.cli));
        const where = isReview ? `roles.${role} (reviewing ${authors[0]})` : `roles.${role}`;
        if (!live.length) issues.push({ level: "error", path: where, message: "no usable model in the chain" });
        else if (live.every((m) => opts.paused?.includes(m.cli))) issues.push({ level: "warning", path: where, message: "every model in the chain is on a paused account" });
      } catch (e) {
        issues.push({ level: "error", path: `roles.${role}`, message: e instanceof ConfigError ? e.message : String(e) });
      }
    }
    if (rc.bash && rc.environment === "main") issues.push({ level: "warning", path: `roles.${role}.bash`, message: "a shell in the main checkout is not a disposable environment" });
    if ((rc.tools ?? []).includes("Bash") && !rc.bash) issues.push({ level: "error", path: `roles.${role}.tools`, message: "Bash is only granted through bash: true" });
  }
  const w = cfg.roles.worker;
  if (w?.tier && w.family && w.family !== "other") {
    if (buildLadder(cfg, { tier: w.tier, family: w.family, effort: w.effort ?? "medium" }).length === 0) issues.push({ level: "error", path: "escalation", message: "escalation ladder is empty" });
  }
  for (const k of Object.keys((cfg as unknown as { env?: Record<string, string> }).env ?? {})) {
    if (isApiKeyVar(k)) issues.push({ level: "error", path: `env.${k}`, message: "API keys are never allowed (subscriptions only)" });
  }
  return issues;
}
