import * as vscode from "vscode";
import { relative } from "node:path";
import { exec, type LogEntry } from "@helicon/core";
import type { HarnessSession } from "./session.js";

/** History view: runs with their events; "Why did this change?" via git blame → trailers → run. */
export async function showHistory(session: HarnessSession, filter?: { run?: string; task?: string }): Promise<void> {
  const log = session.harness.recorder.log;
  const v = log.verify();
  const entries: LogEntry[] = [...log.entries()].filter((e) => (!filter?.run || e.run === filter.run) && (!filter?.task || !e.task || e.task === filter.task));
  if (!filter) {
    const runs = [...new Set(entries.filter((e) => e.type === "run.started").map((e) => e.run!))].reverse();
    const pick = await vscode.window.showQuickPick(
      runs.map((r) => {
        const start = entries.find((e) => e.run === r && e.type === "run.started")!;
        const end = entries.find((e) => e.run === r && e.type === "run.finished");
        return { label: r, description: String((end?.data as any)?.status ?? "running"), detail: String((start.data as any).prompt).slice(0, 120) };
      }),
      { title: `History (${v.ok ? `${v.count} entries, chain intact` : `CHAIN BROKEN at ${v.seq}`})` },
    );
    if (!pick) return;
    return showHistory(session, { run: pick.label });
  }
  const lines = entries.filter((e) => !["cli.event", "usage.turn"].includes(e.type)).map((e) => `${String(e.seq).padStart(6)} ${e.ts} ${e.task ?? "-"}${e.attempt ? "#" + e.attempt : ""} ${e.type} ${JSON.stringify(e.data).slice(0, 400)}`);
  const doc = await vscode.workspace.openTextDocument({ content: lines.join("\n"), language: "log" });
  await vscode.window.showTextDocument(doc, { preview: true });
}

export async function whyChanged(session: HarnessSession): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return;
  const root = session.folder.uri.fsPath;
  const file = relative(root, ed.document.uri.fsPath);
  const line = ed.selection.active.line + 1;
  const blame = await exec("git", ["blame", "-L", `${line},${line}`, "--porcelain", "--", file], { cwd: root, check: false });
  const sha = blame.stdout.split(" ")[0];
  if (!sha || /^0+$/.test(sha)) return void vscode.window.showInformationMessage("This line is not committed yet.");
  const msg = (await exec("git", ["log", "-1", "--format=%B", sha], { cwd: root })).stdout;
  const run = msg.match(/^Harness-Run: (\S+)/m)?.[1];
  const task = msg.match(/^Harness-Task: (\S+)/m)?.[1];
  const models = msg.match(/^Harness-Models: (.+)$/m)?.[1];
  if (!run) return void vscode.window.showInformationMessage(`Line ${line} comes from ${sha.slice(0, 10)}, which the harness did not make.`);
  const choice = await vscode.window.showInformationMessage(`Line ${line}: run ${run}, task ${task}. ${models ?? ""}`, "Open run history");
  if (choice) await showHistory(session, { run, task });
}
