import * as vscode from "vscode";
import { HarnessSession } from "./session.js";
import { FeedPanel } from "./feed.js";
import { TaskTree } from "./tasks.js";
import { MainCheckoutWatcher } from "./watcher.js";
import { showRoles } from "./roles.js";
import { showHistory, whyChanged } from "./history.js";
import { showTokens } from "./tokens.js";

let session: HarnessSession | undefined;

export function activate(ctx: vscode.ExtensionContext): void {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  try {
    session = new HarnessSession(folder, ctx.extensionPath, ctx.workspaceState);
  } catch (e) {
    void vscode.window.showErrorMessage(`Helicon: ${(e as Error).message}`);
    return;
  }
  const tree = new TaskTree(session);
  const feed = new FeedPanel(session, vscode.Uri.joinPath(ctx.globalStorageUri, "pasted").fsPath, tree);
  const watcher = new MainCheckoutWatcher(session);
  ctx.subscriptions.push(
    session,
    feed,
    watcher,
    vscode.window.registerTreeDataProvider("helicon.tasks", tree),
    vscode.commands.registerCommand("helicon.openFeed", () => feed.show()),
    vscode.commands.registerCommand("helicon.run", async () => {
      const prompt = await vscode.window.showInputBox({ prompt: "What should the studio build?", ignoreFocusOut: true });
      if (!prompt) return;
      feed.show();
      void session!.start(prompt).catch((e) => vscode.window.showErrorMessage(String(e.message ?? e)));
    }),
    vscode.commands.registerCommand("helicon.cancel", () => session!.cancel()),
    vscode.commands.registerCommand("helicon.roles", () => showRoles(session!)),
    vscode.commands.registerCommand("helicon.history", () => showHistory(session!)),
    vscode.commands.registerCommand("helicon.whyChanged", () => whyChanged(session!)),
    vscode.commands.registerCommand("helicon.tokens", () => showTokens(session!)),
  );
}

export function deactivate(): void {
  session?.cancel();
}
