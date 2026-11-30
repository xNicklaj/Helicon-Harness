import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "../util/exec.js";
import { stripApiKeys } from "../runners/env.js";
import type { CliName } from "../schemas/index.js";

/** A user MCP server a run can be given, and the CLIs that have it. */
export interface AvailableMcpServer {
  name: string;
  clis: CliName[];
}

/** Connected servers from `claude mcp list` lines: `<name>: <target> - <mark> <status>`. */
export function parseClaudeMcpList(text: string): string[] {
  return [...text.matchAll(/^(.+?): .* - \S+ Connected\s*$/gm)].map((m) => m[1]!);
}

/** agy has no machine-readable list, so this reads its documented config files: the global one and each enabled plugin's. */
export function agyMcpServers(home = homedir()): string[] {
  const root = join(home, ".gemini", "config");
  const read = (path: string): any => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return {}; // missing, empty or malformed: nothing to offer
    }
  };
  const on = (path: string) => Object.entries<any>(read(path).mcpServers ?? {}).filter(([, s]) => !s?.disabled).map(([n]) => n);
  const names = on(join(root, "mcp_config.json"));
  const plugins = join(root, "plugins");
  const toggles = read(join(root, "config.json")).plugins ?? {};
  for (const dir of existsSync(plugins) ? readdirSync(plugins) : []) {
    const enabled = toggles[dir]?.enabled ?? !read(join(plugins, dir, "plugin.json")).disabled;
    // agy namespaces a plugin's server as <plugin>_<server>.
    if (enabled) names.push(...on(join(plugins, dir, "mcp_config.json")).map((n) => `${dir}_${n}`));
  }
  return names;
}

/** `claude mcp list` health-checks every server, so this takes a few seconds. A CLI that cannot be run offers none. */
export async function queryMcpServers(cwd: string, bins: { claude?: string } = {}, home = homedir()): Promise<AvailableMcpServer[]> {
  const res = await exec(bins.claude ?? "claude", ["mcp", "list"], { cwd, env: stripApiKeys(process.env).env, check: false }).catch(() => undefined);
  const found = new Map<string, CliName[]>();
  const add = (cli: CliName, names: string[]) => names.forEach((n) => found.set(n, [...(found.get(n) ?? []), cli]));
  add("claude", res?.code === 0 ? parseClaudeMcpList(res.stdout) : []);
  add("agy", agyMcpServers(home));
  return [...found].map(([name, clis]) => ({ name, clis })).sort((a, b) => a.name.localeCompare(b.name));
}
