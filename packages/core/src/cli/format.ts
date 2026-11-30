import type { HarnessEvent } from "../events/types.js";

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

export const colors = c;

/** Final-review lines for the result approval: findings, or a notice when the review did not run. */
export function finalReviewLines(d: Record<string, any>): string[] {
  if (d.final_review) return (d.final_review.findings as any[]).map((f) => `  final review [${f.severity}] ${f.rationale}`);
  if (d.final_review_error) return [c.yellow("Final review did not run: " + d.final_review_error)];
  return [];
}

/** Facts-first one-line rendering of an event for the terminal feed (personas only as name labels). */
export function formatEvent(e: HarnessEvent, verbose = false): string | undefined {
  const d = e.data as Record<string, any>;
  const t = e.task ? c.cyan(`[${e.task}${e.attempt ? "#" + e.attempt : ""}]`) + " " : "";
  const who = d.persona ? `${d.persona} (${d.model ?? d.reviewer?.model ?? ""}) ` : "";
  switch (e.type) {
    case "run.started":
      return c.bold(`Run ${e.run} started: ${String(d.prompt).slice(0, 120)}`);
    case "route.decided":
      return `Council · routing: ${d.complexity}, planning tier ${d.planning_tier} — ${d.rationale}`;
    case "scan.completed":
      return `Council · scan${d.cached ? " (cached)" : ""}: ${d.engine}; ${String(d.summary).slice(0, 160)}`;
    case "plan.proposed":
      return d.tasks ? `Council · plan: ${d.tasks.length} task(s): ${d.tasks.map((x: any) => x.id).join(", ")}` : d.respec ? `Re-spec of ${e.task}: ${d.respec.goal}` : `Follow-up tasks: ${(d.followups ?? []).map((x: any) => x.id).join(", ")}`;
    case "plan.reviewed":
      return `Plan review round ${d.round} by ${who}: ${d.findings.length} finding(s) (${d.findings.filter((f: any) => f.severity === "blocker").length} blocker) — ${d.summary}`;
    case "task.started":
      return `${t}started (${d.kind}): ${d.goal}`;
    case "attempt.started":
      return `${t}attempt on ${d.family}/${d.tier} effort ${d.effort} in ${d.env}${d.reason !== "initial" ? ` (${d.reason})` : ""}`;
    case "cli.spawned":
      return verbose ? c.dim(`${t}spawn ${d.cli} ${d.role} model=${d.model} effort=${d.effort}${d.persona ? " persona=" + d.persona : ""}`) : undefined;
    case "cli.exited":
      return d.status === "ok" ? (verbose ? c.dim(`${t}${d.cli} ${d.role} exited ok in ${d.duration_ms}ms`) : undefined) : c.yellow(`${t}${d.cli} ${d.role}: ${d.status}${d.error ? " — " + String(d.error).slice(0, 200) : ""}`);
    case "preset.ran":
      return `${t}preset ${d.preset}: exit ${d.exit_code}${d.source === "harness-mcp" ? " (by agent)" : ""}`;
    case "review.verdict":
      return `${t}${d.verdict === "accept" ? c.green("accepted") : c.red("rejected")} by ${d.reviewer?.model ?? "?"}@${d.reviewer?.cli ?? "?"}${d.persona ? ` (${d.persona})` : ""}: ${d.summary}` +
        (d.findings?.length ? "\n" + d.findings.map((f: any) => `    - [${f.severity}] ${f.file ? f.file + ": " : ""}${f.rationale}`).join("\n") : "");
    case "escalation":
      return c.yellow(`${t}Calling on an elder: ${d.from.family}/${d.from.tier} → ${d.to.family}/${d.to.tier} (${d.reason})`);
    case "task.finished":
      return `${t}${d.status === "merged" ? c.green("merged") : c.yellow(d.status)}${d.sha ? " " + String(d.sha).slice(0, 10) : ""}${d.reason ? " — " + d.reason : ""}`;
    case "task.waiting":
      return c.yellow(`${t}waiting: ${d.reason}`);
    case "final_review.completed":
      return `Chorus · final review by ${d.reviewer}: ${d.verdict} — ${d.summary}`;
    case "quota.paused":
      return c.yellow(`Resting · ${d.account} account paused until ${d.until}`);
    case "quota.resumed":
      return `${d.account} account resumed`;
    case "studio.message":
      return d.raw === "quota.paused" || d.raw === "quota.resumed" || d.raw === "user.edits_shelved" ? undefined : c.dim(`${d.persona}: ${d.text ?? d.message}`); // shelve has its own line
    case "lock.acquired":
      return verbose ? c.dim(`${t}main checkout locked`) : undefined;
    case "editor.action_required":
      return c.bold(c.yellow(`Editor action needed: ${d.message}`));
    case "user.edits_shelved":
      return c.yellow(`${t}your edits to ${d.files?.length ?? 0} file(s) are shelved on ${d.ref}; get them back with: ${d.command}`) +
        (d.whole_files?.length ? "\n" + c.yellow(`  ${d.whole_files.join(", ")} saved whole, including changes the agent made`) : "");
    case "run.promoted":
      return c.green(`Promoted: ${d.target} → ${String(d.sha).slice(0, 10)}${d.rebased ? " (rebased onto moved branch)" : ""}`);
    case "run.rolled_back":
      return c.yellow(`Tragedy · run rolled back: ${d.reason}`);
    case "run.finished":
      return c.bold(`Run finished: ${d.status}${d.error ? " — " + d.error : ""}`);
    case "warning":
      return c.yellow(`warning: ${d.message}`);
    case "error":
      return c.red(`error: ${d.message}`);
    case "usage.mismatch":
      return c.yellow(`${t}usage mismatch: turns ${d.turn_sum} vs result ${d.result_total}`);
    default:
      return verbose && !["agent.live", "cli.event", "usage.turn", "tool.called", "usage.recorded", "vcs.action"].includes(e.type) ? c.dim(`${e.type} ${JSON.stringify(d).slice(0, 160)}`) : undefined;
  }
}
