import type { CliName, Family, Tier } from "../schemas/index.js";
import { EFFORTS, type Effort, type HarnessConfig, type ModelEntry, type RoleConfig } from "./types.js";

export const FAMILIES: Family[] = ["claude", "gemini"];
export const otherFamily = (f: Family): Family => (f === "claude" ? "gemini" : "claude");

/** Family is determined by the model, not the CLI (Opus via agy is still Claude). */
export function familyOf(cfg: HarnessConfig, modelId: string, cli?: CliName): Family | undefined {
  const m = cfg.models.find((x) => x.id === modelId && (!cli || x.cli === cli)) ?? cfg.models.find((x) => x.id === modelId);
  if (m) return m.family;
  if (/claude|opus|sonnet|haiku|fable/i.test(modelId)) return "claude";
  if (/gemini/i.test(modelId)) return "gemini";
  return undefined;
}

/** The primary model for a (family, tier) seat: prefer the family's native CLI. */
export function seatModel(cfg: HarnessConfig, family: Family, tier: Tier): ModelEntry | undefined {
  const native: CliName = family === "claude" ? "claude" : "agy";
  const candidates = cfg.models.filter((m) => m.family === family && m.tier === tier);
  return candidates.find((m) => m.cli === native) ?? candidates[0];
}

export function parseModelRef(cfg: HarnessConfig, ref: string): ModelEntry | undefined {
  const [id, cli] = ref.split("@") as [string, CliName | undefined];
  const m = cfg.models.find((x) => x.id === id && (!cli || x.cli === cli));
  if (m) return m;
  const fam = familyOf(cfg, id, cli);
  if (!fam) return undefined;
  return { id, cli: cli ?? (fam === "claude" ? "claude" : "agy"), family: fam, label: `Guest: ${id}` };
}

export function bumpEffort(e: Effort): Effort {
  const i = EFFORTS.indexOf(e);
  return EFFORTS[Math.min(i + 1, EFFORTS.length - 1)]!;
}

export interface ResolveContext {
  /** Tier override (task spec tier, escalation rung, large input). */
  tier?: Tier;
  /** Family override (task spec `worker`, escalation family switch). */
  family?: Family;
  effort?: Effort;
  /** Families that authored what is being reviewed (cross-family rule). */
  authors?: Family[];
  /** Use the role's `large_tier`. */
  large?: boolean;
}

export interface ResolvedRole {
  role: string;
  config: RoleConfig;
  /** Primary model, then fallbacks; all satisfy the cross-family rule. */
  chain: ModelEntry[];
  tier?: Tier;
  family: Family;
  effort: Effort;
  /** True when this is a review step (family: other). */
  isReview: boolean;
  /** Mixed authorship → frontier reviewer from either family at high effort. */
  mixedAuthorship: boolean;
}

export class ConfigError extends Error {}

/**
 * Resolves a role to a concrete model chain. Hard rule (§2a): every review
 * step uses a model from a different family than the authors; fallbacks never
 * break it (the caller waits instead).
 */
export function resolveRole(cfg: HarnessConfig, role: string, ctx: ResolveContext = {}): ResolvedRole {
  const rc = cfg.roles[role];
  if (!rc) throw new ConfigError(`unknown role ${role}`);
  const isReview = rc.family === "other";
  const authors = [...new Set(ctx.authors ?? [])];
  const mixed = isReview && authors.length > 1;

  let tier: Tier | undefined = ctx.tier ?? (ctx.large && rc.large_tier ? rc.large_tier : rc.tier);
  let effort: Effort = ctx.effort ?? rc.effort ?? "medium";
  let allowed: Family[];
  if (isReview) {
    if (authors.length === 0) throw new ConfigError(`review role ${role} needs the authors' families`);
    if (mixed) {
      tier = "frontier";
      if (EFFORTS.indexOf(effort) < EFFORTS.indexOf("high")) effort = "high";
      allowed = [...FAMILIES];
    } else {
      allowed = FAMILIES.filter((f) => !authors.includes(f));
    }
  } else {
    allowed = [ctx.family ?? (rc.family as Family | undefined) ?? "claude"];
  }

  const chain: ModelEntry[] = [];
  const push = (m: ModelEntry | undefined) => {
    if (!m) return;
    if (!allowed.includes(m.family)) return; // never offer a same-family reviewer
    if (!chain.some((c) => c.id === m.id && c.cli === m.cli)) chain.push(m);
  };

  if (rc.model && !ctx.tier && !ctx.family) {
    const m = parseModelRef(cfg, rc.cli ? `${rc.model}@${rc.cli}` : rc.model);
    if (isReview && m && !allowed.includes(m.family)) {
      throw new ConfigError(`role ${role} pins ${rc.model} (${m.family}) but must review ${authors.join("+")} work`);
    }
    push(m);
  }
  if (tier) {
    for (const fam of allowed) {
      const preferredCli = rc.cli && !isReview ? rc.cli : undefined;
      const seats = cfg.models.filter((m) => m.family === fam && m.tier === tier);
      seats.sort((a, b) => cliRank(a, fam, preferredCli) - cliRank(b, fam, preferredCli));
      for (const s of seats) push(s);
    }
  }
  for (const f of rc.fallbacks ?? []) push(parseModelRef(cfg, f));
  if (chain.length === 0) throw new ConfigError(`role ${role}: no usable model for families ${allowed.join(",")} tier ${tier}`);
  return { role, config: rc, chain, tier, family: chain[0]!.family, effort, isReview, mixedAuthorship: mixed };
}

function cliRank(m: ModelEntry, fam: Family, preferred?: CliName): number {
  if (preferred) return m.cli === preferred ? 0 : 1;
  return m.cli === (fam === "claude" ? "claude" : "agy") ? 0 : 1;
}

export interface LadderStep {
  rung: number;
  tier: Tier;
  family: Family;
  effort: Effort;
  /** Retry index on this rung (0 = first try). */
  retry: number;
  reason: "initial" | "retry_with_feedback" | "escalate" | "effort_bump" | "switch_family";
}

/**
 * Escalation ladder (§2a): starts at the task's assigned tier, one retry per
 * rung (last retry with bumped effort), optionally the other family's
 * frontier model at the top.
 */
export function buildLadder(cfg: HarnessConfig, start: { tier: Tier; family: Family; effort: Effort }): LadderStep[] {
  const esc = cfg.escalation;
  const ladder = esc.ladder;
  let startIdx = ladder.indexOf(start.tier);
  if (startIdx < 0) startIdx = 0;
  const steps: LadderStep[] = [];
  for (let i = startIdx; i < ladder.length; i++) {
    const tier = ladder[i]!;
    if (!seatModel(cfg, start.family, tier) && !cfg.models.some((m) => m.family === start.family && m.tier === tier)) continue;
    const baseEffort = i === startIdx ? start.effort : (cfg.roles.worker?.effort ?? start.effort);
    const tries = 1 + Math.max(0, esc.retries_per_rung);
    for (let r = 0; r < tries; r++) {
      const last = r === tries - 1 && r > 0;
      const effort = last && esc.effort_bump ? bumpEffort(baseEffort) : baseEffort;
      steps.push({
        rung: i,
        tier,
        family: start.family,
        effort,
        retry: r,
        reason: steps.length === 0 ? "initial" : r === 0 ? "escalate" : last && esc.effort_bump ? "effort_bump" : "retry_with_feedback",
      });
    }
  }
  if (esc.switch_family_at_top) {
    const other = otherFamily(start.family);
    const top = ladder[ladder.length - 1]!;
    if (seatModel(cfg, other, top)) {
      steps.push({ rung: ladder.length, tier: top, family: other, effort: "high", retry: 0, reason: "switch_family" });
    }
  }
  return steps;
}
