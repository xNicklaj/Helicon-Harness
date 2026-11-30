/** Who caused an event (§7a). */
export type Actor = "user" | "harness" | `agent:${string}`;

/**
 * Known event types. The list is open (`string & {}`) so subscribers can
 * forward unknown CLI events, but everything the core emits is listed here.
 */
export type EventType =
  | "run.started"
  | "run.finished"
  | "run.promoted"
  | "run.rolled_back"
  | "route.decided"
  | "scan.completed"
  | "plan.proposed"
  | "plan.reviewed"
  | "plan.approved"
  | "question.asked"
  | "task.queued"
  | "task.started"
  | "task.waiting"
  | "task.finished"
  | "attempt.started"
  | "attempt.resolved"
  | "escalation"
  | "cli.spawned"
  | "cli.event"
  | "agent.live"
  | "cli.exited"
  | "cli.killed"
  | "tool.called"
  | "preset.ran"
  | "review.verdict"
  | "final_review.completed"
  | "approval.requested"
  | "approval.granted"
  | "approval.denied"
  | "answer.given"
  | "cancel"
  | "quota.paused"
  | "quota.resumed"
  | "lock.acquired"
  | "lock.released"
  | "vcs.action"
  | "editor.hook"
  | "editor.action_required"
  | "editor.action_confirmed"
  | "user.edit_detected"
  | "user.edits_shelved"
  | "usage.turn"
  | "usage.recorded"
  | "usage.mismatch"
  | "studio.message"
  | "journal.updated"
  | "warning"
  | "error"
  | (string & {});

export interface HarnessEvent<D = Record<string, unknown>> {
  type: EventType;
  ts: string;
  actor: Actor;
  project?: string;
  run?: string;
  task?: string;
  attempt?: number;
  machine?: string;
  data: D;
  /** Content-addressed blob hashes (transcripts, diffs, screenshots). */
  blobs?: string[];
}

export type EventInput<D = Record<string, unknown>> = Omit<HarnessEvent<D>, "ts" | "actor"> & {
  actor?: Actor;
  ts?: string;
};

/** Responses flowing back into the core (§4 "Accepts responses"). */
export type Response =
  | { type: "approval.granted"; approvalId: string; choice?: string; data?: Record<string, unknown> }
  | { type: "approval.denied"; approvalId: string; feedback?: string; data?: Record<string, unknown> }
  | { type: "answer.given"; approvalId: string; answers: Record<string, string> }
  | { type: "editor.action_confirmed"; approvalId: string }
  | { type: "cancel"; run?: string; task?: string; reason?: string };
