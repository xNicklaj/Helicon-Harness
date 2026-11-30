import * as vscode from "vscode";
import { buildRecap, type HarnessEvent } from "@helicon/core";
import type { HarnessSession } from "./session.js";
import { RunStatus } from "./status.js";
import { html } from "./feedHtml.js";
import { renderEvent } from "./render.js";
import { describeAttachment, discardPasted, prunePasted, savePasted } from "./pasted.js";

/**
 * Studio feed (§2b): run events as messages from the team, with approval
 * controls. Every message has a "show raw" view of its underlying event.
 */
export class FeedPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private subs: vscode.Disposable[] = [];
  private status = new RunStatus();
  private liveTimer?: NodeJS.Timeout;

  constructor(
    private session: HarnessSession,
    private pasteDir: string,
  ) {
    prunePasted(pasteDir);
    this.subs.push(
      session.onEvent((e) => {
        this.status.apply(e);
        this.post(e);
        this.postStatus();
      }),
      session.onLive((e) => this.onLive(e)),
      new vscode.Disposable(
        session.harness.bus.onResponse((r) => {
          this.status.respond(r);
          this.postStatus();
        }),
      ),
    );
  }

  show(): void {
    if (this.panel) return this.panel.reveal();
    this.panel = vscode.window.createWebviewPanel("helicon.feed", "Helicon Studio", vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = html(vscode.workspace.getConfiguration("helicon").get("showRaw", false));
    this.panel.onDidDispose(() => (this.panel = undefined));
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    for (const e of this.session.events) this.post(e);
    this.postStatus();
    this.postMcp();
  }

  /** Without `servers` this only sets the badge; the webview keeps any list it has. */
  private postMcp(servers?: unknown): void {
    void this.panel?.webview.postMessage({ type: "mcp", selected: this.session.mcpSelected, servers });
  }

  private postStatus(): void {
    void this.panel?.webview.postMessage({ type: "status", status: this.status.current });
  }

  /** A new block shows at once, in its place; changes to it are batched, a few screen updates a second. */
  private onLive(e: HarnessEvent): void {
    if (e.data.kind === "start") return this.post(e);
    this.liveTimer ??= setTimeout(() => {
      this.liveTimer = undefined;
      const blocks = this.session.live.take();
      if (blocks.length) void this.panel?.webview.postMessage({ type: "live", blocks });
    }, 300);
  }

  private post(e: HarnessEvent): void {
    if (e.type === "agent.live") {
      const block = this.session.live.snapshot(String(e.data.agent));
      if (block) void this.panel?.webview.postMessage({ type: "live", blocks: [block] });
      return;
    }
    // The history log has the whole run; session.events is capped. The recorder subscribes to the bus before the session, and appends synchronously, so run.finished is already logged when this runs.
    const body = renderEvent(e, (run) => buildRecap(this.session.harness.recorder.log.entries(), run));
    void this.panel?.webview.postMessage({ type: "event", event: e, html: body });
  }

  private attached(paths: string[]): void {
    void this.panel?.webview.postMessage({ type: "attached", files: paths.map((p) => describeAttachment(this.pasteDir, p)) });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    const bus = this.session.harness.bus;
    switch (m.type) {
      case "start": {
        const attachments = Array.isArray(m.attachments) ? m.attachments.filter((a): a is string => typeof a === "string") : [];
        await this.session
          .start(String(m.prompt), attachments)
          .catch((e) => vscode.window.showErrorMessage(String(e.message ?? e)))
          .finally(() => attachments.forEach((a) => discardPasted(this.pasteDir, a))); // the run staged its own copies
        break;
      }
      case "paste":
        try {
          this.attached([savePasted(this.pasteDir, m.data)]);
        } catch (e) {
          void vscode.window.showWarningMessage(`Helicon: ${(e as Error).message}`);
        }
        break;
      case "discard":
        discardPasted(this.pasteDir, String(m.path));
        break;
      case "attach": {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: true });
        if (picked?.length) this.attached(picked.map((u) => u.fsPath));
        break;
      }
      case "approve":
        bus.respond({ type: "approval.granted", approvalId: String(m.approvalId), choice: m.choice as string | undefined });
        break;
      case "deny":
        bus.respond({ type: "approval.denied", approvalId: String(m.approvalId), feedback: (m.feedback as string) || undefined });
        break;
      case "answer":
        bus.respond({ type: "answer.given", approvalId: String(m.approvalId), answers: m.answers as Record<string, string> });
        break;
      case "editorDone":
        bus.respond({ type: "editor.action_confirmed", approvalId: String(m.approvalId) });
        break;
      case "diff": {
        // Open the combined diff of the run in a read-only document.
        const vcs = this.session.harness.project.vcs;
        const text = await vcs.diff(String(m.base), String(m.integration));
        const doc = await vscode.workspace.openTextDocument({ content: text, language: "diff" });
        await vscode.window.showTextDocument(doc, { preview: true });
        break;
      }
      case "cancel":
        this.session.cancel();
        break;
      case "mcp":
        this.postMcp(await this.session.mcpServers().catch(() => []));
        break;
      case "mcpSelect":
        if (Array.isArray(m.selected)) this.session.mcpSelected = m.selected.filter((s): s is string => typeof s === "string");
        break;
      case "roles":
        void vscode.commands.executeCommand("helicon.roles");
        break;
    }
  }

  dispose(): void {
    clearTimeout(this.liveTimer);
    this.panel?.dispose();
    for (const s of this.subs) s.dispose();
  }
}
