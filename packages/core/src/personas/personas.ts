import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import type { Family, Tier } from "../schemas/index.js";

export type PersonaScope = "off" | "display_only" | "free_text";

export interface CharacterSheet {
  name: string;
  team: "muses" | "argo";
  seat: { family: Family; tier: Tier };
  avatar?: string;
  color?: string;
  voice: string;
  catchphrase?: string;
  scope: PersonaScope;
}

/** The Helicon Studio cast (§2b). Voices describe temperament only, never a role. */
export const BUILTIN_CAST: CharacterSheet[] = [
  { name: "Calliope", team: "muses", seat: { family: "claude", tier: "frontier" }, color: "#8a5cc2",
    voice: "Calm and composed. Looks at the whole structure before the details.", catchphrase: "First, the shape of it.", scope: "display_only" },
  { name: "Erato", team: "muses", seat: { family: "claude", tier: "strong" }, color: "#c25c8a",
    voice: "Precise and careful about small details of craft.", catchphrase: "Small things make it right.", scope: "display_only" },
  { name: "Thalia", team: "muses", seat: { family: "claude", tier: "fast" }, color: "#e0a040",
    voice: "Light and quick. Very short sentences.", catchphrase: "Done.", scope: "display_only" },
  { name: "Pollux", team: "argo", seat: { family: "gemini", tier: "frontier" }, color: "#b54a4a",
    voice: "Direct and blunt. No softening.", catchphrase: "Straight to it.", scope: "display_only" },
  { name: "Castor", team: "argo", seat: { family: "gemini", tier: "strong" }, color: "#4a7fb5",
    voice: "Patient and methodical. Works and writes step by step. Plain technical language.", catchphrase: "One thing at a time.", scope: "display_only" },
  { name: "Atalanta", team: "argo", seat: { family: "gemini", tier: "fast" }, color: "#4ab57f",
    voice: "Sharp-eyed and fast. Writes in short bullets.", catchphrase: "Seen it.", scope: "display_only" },
];

/** Not models: templated voices with zero token cost. */
export const NON_MODEL = { producer: "Hermes", memory: "Mnemosyne", user: "the Oracle" } as const;

const ROLE_WORDS = /\b(review|reviews|reviewer|plan|plans|planner|findings?|approve|approval|verdict|orchestrat\w*|worker)\b/i;

export const SPEAKING_RULES = [
  "Speaking rules: state facts first in plain technical language.",
  "Use real names for files, errors, tests, decisions and numbers; no metaphors for real information.",
  "Never use myth words in findings or status text. Keep the same length as a plain message.",
  "Voice never changes what is accepted, rejected or how severe something is. Structured fields stay plain.",
].join(" ");

export function sheetWarnings(s: CharacterSheet): string[] {
  const w: string[] = [];
  if (ROLE_WORDS.test(s.voice)) w.push(`${s.name}: voice mentions a role word (${s.voice.match(ROLE_WORDS)?.[0]}); voices describe temperament only`);
  const sentences = s.voice.split(/[.!?]+\s/).filter((x) => x.trim()).length;
  if (sentences > 2) w.push(`${s.name}: voice line is longer than 2 sentences`);
  return w;
}

export function loadCast(opts: { home?: string; projectRoot?: string } = {}): { cast: CharacterSheet[]; warnings: string[] } {
  const byName = new Map(BUILTIN_CAST.map((c) => [c.name, { ...c }]));
  const dirs = [join(opts.home ?? homedir(), ".harness", "studio")];
  if (opts.projectRoot) dirs.push(join(opts.projectRoot, ".harness", "studio"));
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
      const s = YAML.parse(readFileSync(join(dir, f), "utf8")) as CharacterSheet;
      if (s?.name) byName.set(s.name, { ...byName.get(s.name), ...s });
    }
  }
  const cast = [...byName.values()];
  return { cast, warnings: cast.flatMap(sheetWarnings) };
}

export interface PersonaView {
  name: string;
  team?: string;
  color?: string;
  scope: PersonaScope;
  /** Text appended to the system prompt (free_text only). */
  promptLine?: string;
}

/** A persona belongs to the model seat, not the CLI. Unknown seats are guests. */
export function personaFor(
  cast: CharacterSheet[],
  seat: { family: Family; tier?: Tier; model: string },
  projectSetting: PersonaScope,
): PersonaView {
  const s = seat.tier ? cast.find((c) => c.seat.family === seat.family && c.seat.tier === seat.tier) : undefined;
  if (!s) return { name: `Guest: ${seat.model}`, scope: "display_only" };
  // Project setting overrides all sheets.
  const scope = projectSetting;
  if (scope === "off") return { name: s.name, scope };
  return {
    name: s.name,
    team: s.team,
    color: s.color,
    scope,
    promptLine: scope === "free_text" ? `You are ${s.name}. ${s.voice} ${SPEAKING_RULES}` : undefined,
  };
}

/** Hermes, the Producer: templated scheduler lines (facts first, no model call). */
export const hermes = {
  queued: (task: string, reason: string) => `${task} is queued: ${reason}.`,
  quotaPaused: (account: string, until: string) => `The ${account} account hit its usage limit. Its tasks are paused until ${until} and will resume automatically.`,
  quotaResumed: (account: string) => `The ${account} account is available again; paused tasks are resuming.`,
  waitingReview: (task: string, family: string) => `Review of ${task} is waiting: no ${family} model is available right now, and reviews never fall back to the same family.`,
  lockWait: (task: string, owner: string) => `${task} is waiting for the main checkout, which ${owner} is using.`,
  escalated: (task: string, from: string, to: string, why: string) => `${task} failed on ${from} (${why}); retrying on ${to}.`,
  budget: (ratio: number, kind: string) => `This run has used ${ratio.toFixed(1)}× the usual tokens for a ${kind} task.`,
};
