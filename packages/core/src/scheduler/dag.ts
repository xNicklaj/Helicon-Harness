import type { TaskSpec } from "../schemas/index.js";

export interface DagOptions<R extends { status: string }> {
  parallel: number;
  run: (task: TaskSpec) => Promise<R>;
  /** Tasks already completed in an earlier phase (follow-ups). */
  isDone?: (id: string) => boolean;
  onSkip?: (task: TaskSpec, reason: string) => void;
  signal?: AbortSignal;
}

/**
 * Runs a task DAG: a task starts once all its dependencies merged; dependents
 * of failed or skipped tasks are skipped. Engine tasks serialize themselves
 * on the main-checkout lock inside the task loop.
 */
export async function executeDag<R extends { status: string }>(tasks: TaskSpec[], o: DagOptions<R>): Promise<Map<string, R | { status: "skipped"; reason: string }>> {
  type Out = R | { status: "skipped"; reason: string };
  const results = new Map<string, Out>();
  const pending = new Map(tasks.map((t) => [t.id, t]));
  const running = new Map<string, Promise<void>>();
  let firstError: unknown;

  const depState = (t: TaskSpec): "ready" | "wait" | "blocked" => {
    for (const d of t.depends_on) {
      if (o.isDone?.(d)) continue;
      const r = results.get(d);
      if (!r) {
        if (!pending.has(d) && !running.has(d)) return "blocked"; // unknown dep
        return "wait";
      }
      if (r.status !== "merged") return "blocked";
    }
    return "ready";
  };

  for (;;) {
    if (firstError === undefined && !o.signal?.aborted) {
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const [id, t] of pending) {
          const s = depState(t);
          if (s === "blocked") {
            pending.delete(id);
            const reason = `dependency failed: ${t.depends_on.filter((d) => results.get(d)?.status !== "merged" && !o.isDone?.(d)).join(", ")}`;
            results.set(id, { status: "skipped", reason });
            o.onSkip?.(t, reason);
            progressed = true;
          } else if (s === "ready" && running.size < Math.max(1, o.parallel)) {
            pending.delete(id);
            const p = o
              .run(t)
              .then((r) => void results.set(id, r))
              .catch((e) => {
                if (firstError === undefined) firstError = e;
              })
              .finally(() => running.delete(id));
            running.set(id, p);
            progressed = true;
          }
        }
      }
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  if (firstError !== undefined) throw firstError;
  if (o.signal?.aborted) throw o.signal.reason ?? new Error("cancelled");
  for (const [id, t] of pending) {
    results.set(id, { status: "skipped", reason: "not started" });
    o.onSkip?.(t, "not started");
  }
  return results;
}
