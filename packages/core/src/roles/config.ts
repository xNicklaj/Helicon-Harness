import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { BUILTIN_DEFAULTS } from "./defaults.js";
import type { HarnessConfig } from "./types.js";

export type LayerName = "builtin" | "global" | "project" | "run";

export interface Layer {
  name: LayerName;
  source: string;
  data: unknown;
}

export interface LayeredConfig {
  config: HarnessConfig;
  /** Dotted path → layer that set the value (§2a "The UI shows which layer every value comes from"). */
  provenance: Record<string, LayerName>;
  layers: Layer[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Deep merge; arrays and scalars replace. Records where each leaf came from. */
export function mergeLayers(layers: Layer[]): { value: Record<string, unknown>; provenance: Record<string, LayerName> } {
  const value: Record<string, unknown> = {};
  const provenance: Record<string, LayerName> = {};
  const mergeInto = (dst: Record<string, unknown>, src: Record<string, unknown>, path: string, layer: LayerName) => {
    for (const [k, v] of Object.entries(src)) {
      const p = path ? `${path}.${k}` : k;
      if (isPlainObject(v)) {
        if (!isPlainObject(dst[k])) dst[k] = {};
        mergeInto(dst[k] as Record<string, unknown>, v, p, layer);
      } else if (v !== undefined) {
        dst[k] = structuredClone(v);
        // drop stale provenance of children that a scalar/array replaced
        for (const key of Object.keys(provenance)) if (key.startsWith(p + ".")) delete provenance[key];
        provenance[p] = layer;
      }
    }
  };
  for (const l of layers) if (isPlainObject(l.data)) mergeInto(value, l.data, "", l.name);
  return { value, provenance };
}

/** Models are a list: merge by `id@cli` instead of replacing the array. */
function mergeModels(layers: Layer[]): HarnessConfig["models"] {
  const map = new Map<string, HarnessConfig["models"][number]>();
  for (const l of layers) {
    const ms = isPlainObject(l.data) ? (l.data.models as unknown) : undefined;
    if (!Array.isArray(ms)) continue;
    for (const m of ms) map.set(`${m.id}@${m.cli}`, { ...map.get(`${m.id}@${m.cli}`), ...m });
  }
  return [...map.values()];
}

function readYaml(file: string): unknown {
  return YAML.parse(readFileSync(file, "utf8"));
}

/**
 * A project role file may be a full config fragment or a single role in the
 * §4 shape (`name: reviewer`, `cli: claude`, ...).
 */
export function normalizeRoleFile(data: unknown): unknown {
  if (isPlainObject(data) && typeof data.name === "string" && !("roles" in data)) {
    const { name, ...rest } = data;
    return { roles: { [name]: rest } };
  }
  return data;
}

export function globalConfigPath(home = homedir()): string {
  return join(home, ".harness", "roles.yaml");
}

export function loadLayers(opts: { projectRoot?: string; home?: string; runOverride?: unknown } = {}): Layer[] {
  const layers: Layer[] = [{ name: "builtin", source: "builtin", data: BUILTIN_DEFAULTS }];
  const g = globalConfigPath(opts.home);
  if (existsSync(g)) layers.push({ name: "global", source: g, data: readYaml(g) });
  if (opts.projectRoot) {
    const dir = join(opts.projectRoot, ".harness", "roles");
    if (existsSync(dir)) {
      for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
        const p = join(dir, f);
        layers.push({ name: "project", source: p, data: normalizeRoleFile(readYaml(p)) });
      }
    }
  }
  if (opts.runOverride) layers.push({ name: "run", source: "per-run override", data: opts.runOverride });
  return layers;
}

export function resolveConfig(layers: Layer[]): LayeredConfig {
  const withoutModels = layers.map((l) => {
    if (!isPlainObject(l.data)) return l;
    const { models: _m, ...rest } = l.data;
    return { ...l, data: rest };
  });
  const { value, provenance } = mergeLayers(withoutModels);
  const models = mergeModels(layers);
  for (const l of layers) if (isPlainObject(l.data) && Array.isArray(l.data.models)) provenance["models"] = l.name;
  return { config: { ...(value as unknown as HarnessConfig), models }, provenance, layers };
}

export function loadConfig(opts: { projectRoot?: string; home?: string; runOverride?: unknown } = {}): LayeredConfig {
  return resolveConfig(loadLayers(opts));
}
