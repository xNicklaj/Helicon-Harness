import { createHarness, type HarnessEvent, type Harness } from "../src/index.js";
import { fakeClis, makeRepo, tmp } from "./helpers.js";

// Shared by the e2e-*.test.ts files; they are split so vitest can run them in parallel.

export const COMMANDS = `tests:\n  run: node -e "const ok=require('fs').readFileSync('feature.txt','utf8').trim()==='good';if(!ok)console.log('FAIL feature.txt');process.exit(ok?0:1)"\nlint:\n  run: 'node -e ""'\n`;

export const route = { complexity: "normal", planning_tier: "frontier", rationale: "multi-step" };
export const scan = { engine: "none", summary: "Tiny repo with a README." };
export const task = (id: string, deps: string[] = [], extra: Record<string, unknown> = {}) => ({
  id, goal: `Do ${id}`, kind: "code", depends_on: deps, files_in_scope: ["feature.txt"], acceptance_criteria: ["tests pass"], checks: ["tests"], ...extra,
});
export const accept = { verdict: "accept", findings: [], summary: "Meets the criteria." };
export const reject = { verdict: "reject", findings: [{ severity: "blocker", file: "feature.txt", rationale: "Wrong content written." }], summary: "No." };
export const done = (summary = "Wrote feature.txt") => ({ task_id: "$TASK", status: "done", summary, files_changed: ["feature.txt"], commands_run: [] });

export function setup(scenario: Record<string, unknown>, files: Record<string, string> = {}, auto: Record<string, (e: HarnessEvent, h: Harness) => void> = {}) {
  const repo = makeRepo({ "README.md": "# demo\n", ".harness/commands.yaml": COMMANDS, ...files });
  const f = fakeClis(scenario);
  const h = createHarness({ projectRoot: repo, home: tmp(), stateDir: tmp(), machine: "test", binaries: { claude: f.claude, agy: f.agy } });
  const events: HarnessEvent[] = [];
  h.bus.subscribe((e) => {
    events.push(e);
    if (e.type === "approval.requested") {
      const kind = String(e.data.kind);
      const handler = auto[kind];
      if (handler) return void setImmediate(() => handler(e, h));
      setImmediate(() => h.bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId), choice: kind === "result" ? "approve" : undefined }));
    }
  });
  return { repo, f, h, events };
}
