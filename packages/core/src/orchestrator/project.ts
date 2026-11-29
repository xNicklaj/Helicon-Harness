import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import YAML from "yaml";
import type { EventBus } from "../events/bus.js";
import { loadConfig, type LayeredConfig } from "../roles/config.js";
import { loadPresets, type Presets } from "../presets/presets.js";
import type { McpServerSpec } from "../runners/types.js";
import type { VcsAdapter } from "../vcs/adapter.js";
import { GitAdapter } from "../vcs/git.js";
import { DiversionAdapter } from "../vcs/diversion.js";
import { loadCast, type CharacterSheet } from "../personas/personas.js";
import { LayeredEditorHooks, NoEditor, type EditorConfig, type EditorHooks } from "../editor/hooks.js";

export interface ProjectYaml {
  name?: string;
  vcs?: "git" | "diversion";
  engine?: "unreal" | "unity" | "none";
  /** Path to the .uproject / Unity project, exposed to presets as {project}. */
  project_file?: string;
  personas?: "off" | "display_only" | "free_text";
  editor?: Omit<EditorConfig, "engine" | "cwd">;
  watcher_ignore?: string[];
  conflicts?: "new_attempt" | "ask_user";
}

export interface Project {
  root: string;
  name: string;
  yaml: ProjectYaml;
  layered: LayeredConfig;
  presets: Presets;
  mcpGroups: Record<string, McpServerSpec>;
  cast: CharacterSheet[];
  castWarnings: string[];
  vcs: VcsAdapter;
  editor: EditorHooks;
  /** Per-project harness state (history, caches) outside the checkout. */
  stateDir: string;
  home: string;
}

export function harnessHome(home = homedir()): string {
  return join(home, ".harness");
}

export function loadProject(root: string, bus: EventBus, opts: { home?: string; runOverride?: unknown; stateDir?: string } = {}): Project {
  const yPath = join(root, ".harness", "project.yaml");
  const yaml: ProjectYaml = existsSync(yPath) ? (YAML.parse(readFileSync(yPath, "utf8")) ?? {}) : {};
  const name = yaml.name ?? basename(root);
  const home = opts.home ?? homedir();
  const layered = loadConfig({ projectRoot: root, home, runOverride: opts.runOverride });
  if (yaml.personas) layered.config.personas = yaml.personas;
  const presets = loadPresets(root);
  const mPath = join(root, ".harness", "mcp-groups.yaml");
  const mcpGroups = existsSync(mPath) ? ((YAML.parse(readFileSync(mPath, "utf8")) ?? {}) as Record<string, McpServerSpec>) : {};
  const { cast, warnings } = loadCast({ home, projectRoot: root });
  const vcs: VcsAdapter = yaml.vcs === "diversion" ? new DiversionAdapter(root, undefined, bus) : new GitAdapter(root, { bus, extraExcludes: [] });
  const engine = yaml.engine && yaml.engine !== "none" ? yaml.engine : undefined;
  const editor: EditorHooks = engine ? new LayeredEditorHooks({ engine, cwd: root, ...(yaml.editor ?? {}) }, bus) : new NoEditor();
  const stateDir = opts.stateDir ?? join(harnessHome(home), "projects", name);
  mkdirSync(stateDir, { recursive: true });
  for (const w of warnings) bus.emit({ type: "warning", data: { source: "personas", message: w } });
  return { root, name, yaml, layered, presets, mcpGroups, cast, castWarnings: warnings, vcs, editor, stateDir, home };
}
