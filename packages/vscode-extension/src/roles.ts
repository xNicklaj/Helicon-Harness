import * as vscode from "vscode";
import { join } from "node:path";
import { resolveRole, validateConfig, type Family } from "@helicon/core";
import type { HarnessSession } from "./session.js";

/**
 * Roles panel (§2a): one card per role with its resolved chain and the layer
 * every value comes from. Editing opens the YAML layer (hand editing and git
 * still work); it never offers a same-family reviewer because resolution
 * filters them out.
 */
export function showRoles(session: HarnessSession): void {
  const p = session.harness.project;
  const cfg = p.layered.config;
  const prov = p.layered.provenance;
  const panel = vscode.window.createWebviewPanel("helicon.roles", "Helicon Roles", vscode.ViewColumn.Active, { enableScripts: true });
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  const cards = Object.entries(cfg.roles).map(([name, rc]) => {
    const ctxs: Array<{ authors?: Family[] }> = rc.family === "other" ? [{ authors: ["claude"] }, { authors: ["gemini"] }] : [{}];
    const chains = ctxs.map((c) => {
      try {
        const r = resolveRole(cfg, name, c);
        const persona = p.cast.find((x) => x.seat.family === r.chain[0]!.family && x.seat.tier === r.chain[0]!.tier)?.name ?? "Guest";
        return `<div>${c.authors ? `reviewing ${c.authors[0]}: ` : ""}<b>${esc(persona)}</b> — ${r.chain.map((m) => esc(`${m.label} (${m.id}@${m.cli})`)).join(" → ")} · effort ${esc(r.effort)}</div>`;
      } catch (e) {
        return `<div style="color:var(--vscode-errorForeground)">${esc((e as Error).message)}</div>`;
      }
    });
    const fields = Object.entries(rc).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(JSON.stringify(v))}</td><td class="layer">${esc(prov[`roles.${name}.${k}`] ?? "")}</td></tr>`);
    return `<section><h3>${esc(name)}</h3>${chains.join("")}<table>${fields.join("")}</table></section>`;
  });
  const issues = validateConfig(cfg).map((i) => `<li class="${i.level}">${esc(i.path)}: ${esc(i.message)}</li>`);
  panel.webview.html = `<!doctype html><html><body style="font-family:var(--vscode-font-family);color:var(--vscode-foreground)">
<style>section{border:1px solid var(--vscode-panel-border);padding:8px;margin:8px 0;border-radius:4px} td{padding:1px 8px;font-size:12px} .layer{opacity:.6} .error{color:var(--vscode-errorForeground)} .warning{color:var(--vscode-editorWarning-foreground)}</style>
<h2>Roles <small>(personas: ${esc(cfg.personas)})</small></h2>
<button onclick="acquireVsCodeApi().postMessage('project')">Edit project layer (.harness/roles/)</button>
<button onclick="acquireVsCodeApi().postMessage('global')">Edit global layer (~/.harness/roles.yaml)</button>
<h3>Pre-run validation</h3><ul>${issues.join("") || "<li>no issues</li>"}</ul>
${cards.join("")}</body></html>`;
  panel.webview.onDidReceiveMessage(async (m) => {
    const target = m === "global" ? join(p.home, ".harness", "roles.yaml") : join(p.root, ".harness", "roles", "overrides.yaml");
    const uri = vscode.Uri.file(target);
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.writeFile(uri, Buffer.from("# Override layer. See `harness defaults` for every field.\nroles: {}\n"));
    }
    await vscode.window.showTextDocument(uri);
  });
}
