import type { HarnessEvent, Response } from "@helicon/core";

export interface Status {
  state: "idle" | "working" | "waiting" | "done" | "failed";
  text: string;
  /** Epoch ms the current stage started; the feed counts up from it. Unset once the run is over. */
  since?: number;
  /** True from the user's cancel until the run ends, so a reopened panel shows Cancel already disabled. */
  cancelling?: boolean;
}

const STAGES: Record<string, string> = {
  router: "Routing", scanner: "Scanning the project", planner: "Planning", plan_reviewer: "Reviewing the plan",
  worker: "Building", reviewer: "Reviewing", final_reviewer: "Final review", summarizer: "Summarizing", journaler: "Writing the journal",
};
const ASKS: Record<string, string> = { plan: "approve the plan", result: "approve the result", questions: "answer the questions" };

const duration = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/** Folds run events and the user's responses into the one line shown at the top of the studio feed. */
export class RunStatus {
  private agents = new Map<string, { text: string; since: number }>();
  private asks = new Map<string, { text: string; since: number }>();
  /** What to show while no agent is running and nothing is asked. */
  private between = { text: "", since: 0 };
  private end?: Status;
  private started = 0;
  private cancelling = false;

  apply(e: HarnessEvent): void {
    const d = e.data as Record<string, any>;
    const at = Date.parse(e.ts);
    const key = `${d.role} ${e.task} ${e.attempt}`;
    if (e.type === "run.started" || e.type === "run.finished") this.cancelling = false;
    if (e.type === "run.started") {
      this.agents.clear();
      this.asks.clear();
      this.end = undefined;
      this.started = at;
      this.between = { text: "Starting", since: at };
    } else if (e.type === "cli.spawned") {
      const stage = `${STAGES[d.role] ?? d.role}${e.task ? ` ${e.task}` : ""}`;
      this.agents.set(key, { text: `${stage} · ${d.persona ? `${d.persona} (${d.model})` : d.model}`, since: at });
    } else if (e.type === "cli.exited") {
      this.agents.delete(key);
      this.between = { text: "Harness working (checks, merging)", since: at };
    } else if (e.type === "task.waiting") {
      this.between = { text: `Paused: ${d.reason}`, since: at };
    } else if (e.type === "approval.requested" || e.type === "editor.action_required") {
      const ask = e.type === "editor.action_required" ? "do a step in the editor" : (ASKS[d.kind] ?? "make a decision");
      this.asks.set(String(d.approvalId), { text: `Waiting for you: ${ask}`, since: at });
    } else if (e.type === "run.finished") {
      const why = d.error ?? d.reason;
      const outcome = d.status === "promoted" ? "merged into your branch" : `${String(d.status).replace("_", " ")}${why ? ` (${why})` : ""}`;
      this.end = { state: d.status === "promoted" ? "done" : "failed", text: `Finished: ${outcome} · took ${duration(at - this.started)}` };
    } else if (e.type === "error" && String(d.message).startsWith("rollback failed")) {
      this.end = { state: "failed", text: String(d.message) };
    }
  }

  respond(r: Response, now = Date.now()): void {
    if (r.type === "cancel") {
      this.cancelling = true;
      this.asks.clear();
      this.agents.clear();
      this.between = { text: "Cancelling and rolling back", since: now };
    } else if (this.asks.delete(r.approvalId)) {
      this.between = { text: "Harness working", since: now };
    }
  }

  get current(): Status {
    const s = this.base();
    return this.cancelling ? { ...s, cancelling: true } : s;
  }

  private base(): Status {
    if (this.end) return this.end;
    if (!this.started) return { state: "idle", text: "" };
    const [ask] = this.asks.values();
    if (ask) return { state: "waiting", ...ask };
    const running = [...this.agents.values()];
    if (!running.length) return { state: "working", ...this.between };
    return { state: "working", text: running.map((a) => a.text).join("; "), since: Math.min(...running.map((a) => a.since)) };
  }
}
