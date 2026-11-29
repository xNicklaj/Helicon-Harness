import { exec } from "../util/exec.js";
import { stripApiKeys } from "../runners/env.js";
import type { CliName } from "../schemas/index.js";

/**
 * Models each logged-in CLI can actually use (Roles panel dropdowns and
 * pre-run validation). agy: parsed from `agy models`; the effort suffix is
 * dropped because the runner passes the base id plus `--effort`. claude: aliases
 * are always accepted; full names are not listable, so only aliases are returned.
 */
export async function queryAvailableModels(bins: { claude?: string; agy?: string } = {}): Promise<Partial<Record<CliName, string[]>>> {
  const out: Partial<Record<CliName, string[]>> = {};
  const env = stripApiKeys(process.env).env;
  const c = await exec(bins.claude ?? "claude", ["--version"], { env, check: false }).catch(() => undefined);
  if (c?.code === 0) out.claude = ["opus", "sonnet", "haiku", "fable"];
  const a = await exec(bins.agy ?? "agy", ["models"], { env, check: false }).catch(() => undefined);
  if (a?.code === 0) out.agy = parseAgyModels(a.stdout);
  return out;
}

export function parseAgyModels(text: string): string[] {
  try {
    const j = JSON.parse(text) as unknown;
    if (Array.isArray(j)) return j.map((m) => (typeof m === "string" ? m : String((m as { id?: string; name?: string }).id ?? (m as { name?: string }).name))).filter(Boolean);
  } catch {
    /* plain text */
  }
  const ids = new Set<string>();
  for (const m of text.matchAll(/\b((?:gemini|claude)-[a-z0-9.-]+)\b/gi)) ids.add(m[1]!.toLowerCase().replace(/-(low|medium|high|xhigh)$/, ""));
  return [...ids];
}
