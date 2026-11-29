import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const FAKE = resolve(__dirname, "fixtures/fake-cli.mjs");

export function tmp(prefix = "hh-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** A git repo with one commit on `main`. */
export function makeRepo(files: Record<string, string> = { "README.md": "# demo\n" }): string {
  const dir = tmp("hh-repo-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Tester");
  git(dir, "config", "user.email", "tester@example.com");
  git(dir, "config", "core.autocrlf", "false"); // Windows git would otherwise turn written LF files into CRLF
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Fake CLI binaries + scenario wiring. */
export function fakeClis(scenario: Record<string, unknown>) {
  const dir = tmp("hh-fake-");
  const state = join(dir, "state");
  mkdirSync(state);
  const scen = join(dir, "scenario.json");
  writeFileSync(scen, JSON.stringify(scenario));
  const log = join(dir, "calls.jsonl");
  const mk = (name: string) => {
    const p = join(dir, name);
    // A node shebang script, not sh or .cmd: cross-spawn runs it as `node <file>` on Windows, and cmd.exe would cut multi-line args.
    const env = { FAKE_CLI: name, FAKE_SCENARIO: scen, FAKE_STATE: state, FAKE_LOG: log };
    writeFileSync(p, `#!/usr/bin/env node\nObject.assign(process.env, ${JSON.stringify(env)});\nimport(${JSON.stringify(pathToFileURL(FAKE).href)}).catch((e) => { console.error(e); process.exit(1); });\n`);
    chmodSync(p, 0o755);
    return p;
  };
  return {
    claude: mk("claude"),
    agy: mk("agy"),
    log,
    calls(): Array<{ cli: string; role: string; model: string; argv: string[]; cwd: string; resume?: string; prompt: string; env: string[] }> {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
  };
}
