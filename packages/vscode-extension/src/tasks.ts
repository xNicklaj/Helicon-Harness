import * as vscode from "vscode";
import type { HarnessEvent } from "@helicon/core";
import type { HarnessSession } from "./session.js";

interface TaskNode {
  id: string;
  goal: string;
  status: string;
  detail: string;
  attempts: Array<{ n: number; label: string; outcome?: string }>;
}

/** Task tree: one node per task with its attempt ladder. */
export class TaskTree implements vscode.TreeDataProvider<TaskNode | TaskNode["attempts"][number]> {
  private tasks = new Map<string, TaskNode>();
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(session: HarnessSession) {
    session.onEvent((e) => this.apply(e));
  }

  /** The current run's tasks, for the Studio sidebar. */
  list(): Array<{ id: string; goal: string; kind: string; status: string }> {
    return [...this.tasks.values()].map(({ id, goal, detail, status }) => ({ id, goal, kind: detail, status }));
  }

  private apply(e: HarnessEvent): void {
    const d = e.data as Record<string, any>;
    if (e.type === "run.started") this.tasks.clear();
    if (e.type === "task.queued") this.tasks.set(e.task!, { id: e.task!, goal: d.spec.goal, status: "queued", detail: d.spec.kind, attempts: [] });
    const t = e.task ? this.tasks.get(e.task) : undefined;
    if (t) {
      if (e.type === "task.started") t.status = "running";
      if (e.type === "task.waiting") t.status = d.reason;
      if (e.type === "attempt.started") {
        t.status = "running";
        t.attempts.push({ n: e.attempt!, label: `${d.family}/${d.tier} · ${d.effort}${d.reason !== "initial" ? " · " + d.reason : ""}` });
      }
      if (e.type === "attempt.resolved") {
        const a = t.attempts.find((x) => x.n === e.attempt);
        if (a) a.outcome = d.outcome;
      }
      if (e.type === "review.verdict") t.status = d.verdict === "accept" ? "accepted" : "rejected";
      if (e.type === "task.finished") t.status = d.status;
    }
    this.emitter.fire();
  }

  getTreeItem(n: TaskNode | TaskNode["attempts"][number]): vscode.TreeItem {
    if ("goal" in n) {
      const item = new vscode.TreeItem(`${n.id}: ${n.goal}`, n.attempts.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
      item.description = `${n.status} · ${n.detail}`;
      item.iconPath = new vscode.ThemeIcon(n.status === "merged" ? "pass" : n.status === "running" ? "sync~spin" : n.status === "exhausted" || n.status === "skipped" ? "error" : n.status.startsWith("waiting") ? "watch" : "circle-outline");
      return item;
    }
    const item = new vscode.TreeItem(`attempt ${n.n}: ${n.label}`);
    item.description = n.outcome ?? "running";
    return item;
  }

  getChildren(n?: TaskNode | TaskNode["attempts"][number]) {
    if (!n) return [...this.tasks.values()];
    return "goal" in n ? n.attempts : [];
  }
}
