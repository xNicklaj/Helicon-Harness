import * as vscode from "vscode";
import { relative, sep } from "node:path";
import type { HarnessSession } from "./session.js";

const IGNORED = ["Intermediate/", "DerivedDataCache/", "Saved/", "Binaries/", "Library/", "Temp/", "Logs/", "obj/", ".git/", ".dv/", ".diversion/", ".harness/run/", ".harness/worktrees/"];

/**
 * "Harness run active" status bar + main-checkout watcher (§3 "Your edits
 * during a run"). VS Code saves are seen directly via document-save events.
 * Known limit: edits made by hand inside the Unity/Unreal editor UI cannot be
 * told apart from the agent's MCP-driven changes.
 */
export class MainCheckoutWatcher implements vscode.Disposable {
  private item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private owner?: { run: string; task: string };
  private warnedRun?: string;
  private subs: vscode.Disposable[] = [];

  constructor(private session: HarnessSession) {
    this.item.command = "helicon.openFeed";
    this.subs.push(
      session.onEvent((e) => {
        if (e.type === "lock.acquired" && e.task) this.owner = { run: e.run!, task: e.task };
        if (e.type === "lock.released" || e.type === "run.finished") this.owner = undefined;
        if (e.type === "run.started") this.item.show();
        if (e.type === "run.finished") this.item.hide();
        this.render();
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc)),
      vscode.workspace.onDidOpenTextDocument((doc) => this.onOpen(doc)),
    );
  }

  private render(): void {
    const run = this.session.activeRun;
    if (!run) return;
    this.item.text = this.owner ? `$(lock) Harness run active: main checkout in use by ${this.owner.task}` : `$(sync~spin) Harness run ${run}`;
    this.item.tooltip = this.owner ? "Don't edit files in this checkout or work in the editor until the task finishes; your changes would be swept into the task." : "Code tasks run in separate worktrees; editing here is fine.";
  }

  private rel(doc: vscode.TextDocument): string | undefined {
    const root = this.session.folder.uri.fsPath;
    const r = relative(root, doc.uri.fsPath);
    if (r.startsWith("..") || r === "") return undefined;
    const norm = r.split(sep).join("/");
    const extra = this.session.harness.project.yaml.watcher_ignore ?? [];
    if ([...IGNORED, ...extra].some((p) => norm.startsWith(p))) return undefined;
    return norm;
  }

  private onSave(doc: vscode.TextDocument): void {
    if (!this.owner) return;
    const r = this.rel(doc);
    if (!r) return;
    // Pause before the snapshot; the core asks keep, shelve or abort.
    this.session.harness.orchestrator.reportUserEdit(this.owner.run, this.owner.task, [r]);
    void vscode.window.showWarningMessage(`You saved ${r} while ${this.owner.task} holds the main checkout. The harness will ask you to keep, shelve or abort these edits.`);
  }

  private onOpen(doc: vscode.TextDocument): void {
    if (!this.owner || this.warnedRun === this.owner.run || !this.rel(doc)) return;
    this.warnedRun = this.owner.run;
    void vscode.window.showInformationMessage(`Heads up: ${this.owner.task} is using the main checkout. Edits saved here would become part of that task.`);
  }

  dispose(): void {
    this.item.dispose();
    for (const s of this.subs) s.dispose();
  }
}
