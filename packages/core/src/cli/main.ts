#!/usr/bin/env node
// node:sqlite is still flagged experimental; keep the terminal feed clean.
const origEmit = process.emitWarning.bind(process);
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  if (String(typeof w === "string" ? w : w.message).includes("SQLite")) return;
  return (origEmit as (...a: unknown[]) => void)(w, ...rest);
}) as typeof process.emitWarning;
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import YAML from "yaml";
import { createHarness } from "../harness.js";
import type { HarnessEvent } from "../events/types.js";
import { resolveRole } from "../roles/resolve.js";
import { validateConfig } from "../roles/validate.js";
import { queryAvailableModels } from "../roles/available.js";
import { BUILTIN_DEFAULTS } from "../roles/defaults.js";
import { HistoryLog } from "../history/log.js";
import { HistoryIndex } from "../history/index-db.js";
import { loadProject } from "../orchestrator/project.js";
import { EventBus } from "../events/bus.js";
import { colors, finalReviewLines, formatEvent } from "./format.js";
import { runSpike } from "./spike.js";

interface Args {
  _: string[];
  [k: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i]!;
    if (s.startsWith("--")) {
      const [k, v] = s.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) a[k] = v;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) a[k] = argv[++i]!;
      else a[k] = true;
    } else a._.push(s);
  }
  return a;
}

const HELP = `harness — multi-model agent harness (orchestrates the official claude and agy CLIs)

Usage:
  harness run "<prompt>" [--project DIR] [--override FILE.yaml] [--verbose] [--yes]
  harness roles [--project DIR] [--check-models]   resolved roles, model chains, provenance, validation
  harness history verify|tail|stats|export|compact [--project DIR] [--run ID] [--n N] [--csv] [--days N] [--cap-mb M]
  harness init [--project DIR] [--engine unity|unreal|none] [--vcs git|diversion]
  harness gc [--project DIR] [--days N]    delete harness refs older than N days
  harness spike [--claude BIN] [--agy BIN] [--out FILE]   Spike #0 probes (uses your subscriptions)
  harness defaults                          print the built-in defaults as YAML

Options:
  --project DIR   project root (default: cwd)
  --yes           auto-approve plan and result (non-interactive use; review the diff yourself)
`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const project = resolve(String(args.project ?? process.cwd()));
  switch (cmd) {
    case "run":
      return cmdRun(project, args);
    case "roles":
      return cmdRoles(project, !!args["check-models"]);
    case "history":
      return cmdHistory(project, args);
    case "init":
      return cmdInit(project, args);
    case "gc": {
      const bus = new EventBus();
      bus.subscribe((e) => {
        if (e.type === "warning") console.error(formatEvent(e));
      });
      const p = loadProject(project, bus);
      const n = await p.vcs.gc(Number(args.days ?? p.layered.config.keep_refs_days));
      console.log(`deleted ${n.refs} harness ref(s), ${n.worktrees} stale worktree folder(s)`);
      return 0;
    }
    case "spike":
      return runSpike({ claude: String(args.claude ?? "claude"), agy: String(args.agy ?? "agy"), out: args.out ? String(args.out) : undefined });
    case "defaults":
      process.stdout.write(YAML.stringify(BUILTIN_DEFAULTS));
      return 0;
    default:
      process.stdout.write(HELP);
      return cmd ? 1 : 0;
  }
}

async function cmdRun(project: string, args: Args): Promise<number> {
  const prompt = args._.slice(1).join(" ");
  if (!prompt) {
    console.error("missing prompt");
    return 1;
  }
  const override = args.override ? YAML.parse(readFileSync(String(args.override), "utf8")) : undefined;
  const h = createHarness({ projectRoot: project, runOverride: override });
  const verbose = !!args.verbose;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const queue: HarnessEvent[] = [];
  let busy = false;
  const handleApprovals = async () => {
    if (busy) return;
    busy = true;
    while (queue.length) await handleApproval(h.bus, queue.shift()!, rl, !!args.yes);
    busy = false;
  };
  h.bus.subscribe((e) => {
    const line = formatEvent(e, verbose);
    if (line) console.log(line);
    if (e.type === "approval.requested" || e.type === "editor.action_required") {
      queue.push(e);
      void handleApprovals();
    }
  });
  process.on("SIGINT", () => {
    console.log(colors.yellow("\ncancelling run (rolling back)…"));
    h.bus.respond({ type: "cancel", reason: "SIGINT" });
  });
  const s = await h.orchestrator.run({ prompt, override });
  rl.close();
  console.log(`tokens: ${s.tokens.total} total, ${s.tokens.wasted} on rejected attempts, cache-read ${(s.tokens.cacheReadRatio * 100).toFixed(0)}%`);
  h.close();
  return s.status === "promoted" ? 0 : 2;
}

async function handleApproval(bus: EventBus, e: HarnessEvent, rl: ReturnType<typeof createInterface>, yes: boolean): Promise<void> {
  const d = e.data as Record<string, any>;
  const id = String(d.approvalId);
  if (e.type === "editor.action_required") {
    if (!yes) await rl.question(colors.bold(`${d.message} Press Enter when done. `));
    bus.respond({ type: "editor.action_confirmed", approvalId: id });
    return;
  }
  if (d.kind === "questions") {
    const answers: Record<string, string> = {};
    for (const q of d.questions as Array<{ id: string; question: string; options?: string[] }>) {
      answers[q.id] = yes ? (q.options?.[0] ?? "") : await rl.question(`${colors.bold("?")} ${q.question}${q.options ? ` [${q.options.join(" / ")}]` : ""} `);
    }
    bus.respond({ type: "answer.given", approvalId: id, answers });
    return;
  }
  if (d.kind === "plan") {
    console.log(colors.bold("\nPlan for approval:"));
    for (const t of d.tasks as any[]) console.log(`  ${t.id} [${t.kind}${t.tier ? ", " + t.tier : ""}${t.worker ? ", " + t.worker : ""}] ${t.goal}${t.depends_on.length ? colors.dim(" after " + t.depends_on.join(", ")) : ""}\n      accept: ${t.acceptance_criteria.join("; ")}`);
    for (const f of (d.unresolved ?? []) as any[]) console.log(colors.yellow(`  unresolved review blocker: ${f.rationale}`));
    for (const x of (d.declined ?? []) as any[]) console.log(colors.dim(`  planner declined finding ${x.finding}: ${x.reason}`));
    if (yes) return bus.respond({ type: "approval.granted", approvalId: id });
    const a = (await rl.question("Approve plan? [y]es / [n]o / or type feedback to revise: ")).trim();
    if (a === "" || /^y(es)?$/i.test(a)) bus.respond({ type: "approval.granted", approvalId: id });
    else if (/^n(o)?$/i.test(a)) bus.respond({ type: "approval.denied", approvalId: id });
    else bus.respond({ type: "approval.denied", approvalId: id, feedback: a });
    return;
  }
  if (d.kind === "result") {
    console.log(colors.bold("\nResult for approval:"));
    for (const t of d.tasks as any[]) console.log(`  ${t.id}: ${t.outcome}${t.attempts ? ` after ${t.attempts} attempt(s)` : ""}`);
    console.log(`  files changed: ${(d.files as string[]).join(", ") || "(none)"}`);
    console.log(colors.dim(`  inspect: git diff ${String(d.base).slice(0, 10)} ${String(d.integration).slice(0, 10)}`));
    for (const l of finalReviewLines(d)) console.log(l);
    console.log(`  tokens: ${d.tokens.total} (wasted ${d.tokens.wasted})`);
    if (yes) return bus.respond({ type: "approval.granted", approvalId: id, choice: "approve" });
    const choices = d.choices as string[];
    const a = (await rl.question(`${choices.join(" / ")}? `)).trim().toLowerCase();
    if (a.startsWith("a")) bus.respond({ type: "approval.granted", approvalId: id, choice: "approve" });
    else if (a.startsWith("f") && choices.includes("followup")) bus.respond({ type: "approval.granted", approvalId: id, choice: "followup" });
    else {
      const fb = (await rl.question("Why? (feedback for the journal, optional) ")).trim();
      bus.respond({ type: "approval.denied", approvalId: id, feedback: fb || undefined });
    }
    return;
  }
  const choices = (d.choices as string[]) ?? ["ok"];
  console.log(colors.bold(`\n${d.message}`));
  const a = yes ? choices[0]! : (await rl.question(`${choices.join(" / ")}? `)).trim();
  bus.respond({ type: "approval.granted", approvalId: id, choice: choices.find((c) => c.startsWith(a)) ?? choices[0] });
}

async function cmdRoles(project: string, checkModels: boolean): Promise<number> {
  const p = loadProject(project, new EventBus());
  const cfg = p.layered.config;
  const prov = p.layered.provenance;
  console.log(colors.bold(`Project ${p.name} (vcs ${p.vcs.name}, personas ${cfg.personas})`));
  for (const [name, rc] of Object.entries(cfg.roles)) {
    const ctxs = rc.family === "other" ? [{ authors: ["claude" as const] }, { authors: ["gemini" as const] }] : [{}];
    for (const ctx of ctxs) {
      try {
        const r = resolveRole(cfg, name, ctx);
        const label = "authors" in ctx ? `${name} (reviews ${ctx.authors![0]})` : name;
        console.log(`  ${label.padEnd(28)} ${r.chain.map((m) => `${m.id}@${m.cli}`).join(" → ")}  effort ${r.effort}  ${colors.dim(`[tier ${prov[`roles.${name}.tier`] ?? "-"}, effort ${prov[`roles.${name}.effort`] ?? "-"}]`)}`);
      } catch (e) {
        console.log(colors.red(`  ${name}: ${(e as Error).message}`));
      }
    }
  }
  const available = checkModels ? await queryAvailableModels() : undefined;
  if (available) console.log(colors.dim(`  usable models: ${Object.entries(available).map(([k, v]) => `${k}: ${v!.join(", ")}`).join(" | ") || "(no CLI found)"}`));
  const issues = validateConfig(cfg, { available });
  for (const i of issues) console.log((i.level === "error" ? colors.red : colors.yellow)(`  ${i.level}: ${i.path}: ${i.message}`));
  for (const w of p.castWarnings) console.log(colors.yellow(`  persona: ${w}`));
  return issues.some((i) => i.level === "error") ? 1 : 0;
}

function cmdHistory(project: string, args: Args): number {
  const p = loadProject(project, new EventBus());
  const dir = join(p.stateDir, "history");
  const log = new HistoryLog(dir);
  const sub = args._[1] ?? "tail";
  if (sub === "verify") {
    const v = log.verify();
    console.log(v.ok ? colors.green(`ok: ${v.count} entries, chain intact`) : colors.red(`BROKEN at seq ${v.seq}: ${v.reason}`));
    return v.ok ? 0 : 1;
  }
  const entries = [...log.entries()].filter((e) => !args.run || e.run === args.run);
  if (sub === "tail") {
    for (const e of entries.slice(-Number(args.n ?? 50))) {
      const line = formatEvent(e, true);
      if (line) console.log(`${colors.dim(String(e.seq).padStart(6))} ${line}`);
    }
    return 0;
  }
  if (sub === "export") {
    if (args.csv) {
      const idx = new HistoryIndex(join(dir, "index.sqlite"));
      idx.sync(log.entries());
      const rows = idx.query<Record<string, unknown>>(`SELECT * FROM usage_with_outcome ${args.run ? "WHERE run = ?" : ""} ORDER BY seq`, ...(args.run ? [String(args.run)] : []));
      const cols = rows[0] ? Object.keys(rows[0]) : [];
      const q = (v: unknown) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
      process.stdout.write([cols.join(","), ...rows.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n") + "\n");
      idx.close();
      return 0;
    }
    for (const e of entries) process.stdout.write(JSON.stringify(e) + "\n");
    return 0;
  }
  if (sub === "compact") {
    // Retention: compress old raw blobs; optional size cap prunes the oldest. Events and hashes stay.
    const r = p.layered.config.retention ?? { compress_after_days: 30 };
    const days = Number(args.days ?? r.compress_after_days);
    const capMb = args["cap-mb"] !== undefined ? Number(args["cap-mb"]) : r.cap_mb;
    const compressed = log.blobs.compressOlderThan(days);
    const pruned = capMb !== undefined ? log.blobs.pruneToCap(capMb * 1024 * 1024) : [];
    log.append({ type: "retention.applied", ts: new Date().toISOString(), actor: "user", project: p.name, data: { compress_after_days: days, cap_mb: capMb, compressed, pruned } });
    console.log(`compressed ${compressed} blob(s), pruned ${pruned.length}`);
    return 0;
  }
  if (sub === "stats") {
    const idx = new HistoryIndex(join(dir, "index.sqlite"));
    idx.sync(log.entries());
    for (const dim of ["role", "model", "family", "task_kind", "outcome"] as const) {
      console.log(colors.bold(`tokens by ${dim}`));
      for (const r of idx.tokensBy(dim, args.run ? `run = '${String(args.run).replace(/'/g, "")}'` : "1=1")) console.log(`  ${String(r.key).padEnd(24)} in ${r.input ?? 0}  out ${r.output ?? 0}  cache-read ${r.cache_read ?? 0}`);
    }
    const w = idx.wastedTokens(args.run ? String(args.run) : undefined);
    console.log(`wasted: ${w.wasted} of ${w.total}`);
    idx.close();
    return 0;
  }
  console.error(`unknown history command ${sub}`);
  return 1;
}

function cmdInit(project: string, args: Args): number {
  const dir = join(project, ".harness");
  mkdirSync(join(dir, "roles"), { recursive: true });
  mkdirSync(join(dir, "prompts"), { recursive: true });
  const write = (f: string, s: string) => {
    const p = join(dir, f);
    if (existsSync(p)) return console.log(colors.dim(`exists: .harness/${f}`));
    writeFileSync(p, s);
    console.log(`wrote .harness/${f}`);
  };
  const engine = String(args.engine ?? "none");
  write("project.yaml", YAML.stringify({ vcs: String(args.vcs ?? "git"), engine, personas: "display_only", conflicts: "new_attempt" }));
  write("commands.yaml", `# Named command presets. Agents run them through harness-mcp's run_preset tool; never through a shell.\ntests:\n  run: npm test\nlint:\n  run: npm run lint\n`);
  write("mcp-groups.yaml", engine === "unreal" ? "unreal-mcp:\n  command: unreal-mcp\n" : engine === "unity" ? "unity-mcp:\n  command: unity-mcp\n" : "{}\n");
  write("roles/README.md", "Project role overrides. One file per role (`name: reviewer` + fields) or full config fragments.\nSee `harness defaults` for every field.\n");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(colors.red(String(e?.stack ?? e)));
    process.exit(1);
  },
);
