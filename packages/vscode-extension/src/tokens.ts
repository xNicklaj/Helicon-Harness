import * as vscode from "vscode";
import type { HarnessSession } from "./session.js";

/** Token dashboard (§7a): group-bys over the SQLite usage index. Relative cost, not quota share. */
export function showTokens(session: HarnessSession): void {
  const idx = session.harness.recorder.index;
  if (!idx) return void vscode.window.showWarningMessage("Token index unavailable (node:sqlite not present in this VS Code runtime). Use `harness history stats` in a terminal.");
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  const table = (title: string, rows: Array<Record<string, unknown>>) => {
    const max = Math.max(1, ...rows.map((r) => Number(r.input ?? 0) + Number(r.output ?? 0)));
    return `<h3>${esc(title)}</h3><table>${rows
      .map((r) => {
        const total = Number(r.input ?? 0) + Number(r.output ?? 0);
        return `<tr><td>${esc(r.key ?? "(none)")}</td><td class="n">${total.toLocaleString()}</td><td><div class="bar" style="width:${Math.round((total / max) * 200)}px"></div></td><td class="n dim">cache-read ${Number(r.cache_read ?? 0).toLocaleString()}</td></tr>`;
      })
      .join("")}</table>`;
  };
  const w = idx.wastedTokens();
  const cache = idx.query<{ role: string; ratio: number }>(
    `SELECT role, 1.0 * SUM(cache_read_tokens) / NULLIF(SUM(input_tokens) + SUM(cache_read_tokens), 0) AS ratio FROM usage WHERE kind='run' GROUP BY role`,
  );
  const perTask = idx.query<{ task_kind: string; avg: number; n: number }>(
    `SELECT task_kind, AVG(t) AS avg, COUNT(*) AS n FROM (SELECT run, task, task_kind, SUM(input_tokens + output_tokens) AS t FROM usage_with_outcome WHERE kind='run' AND role='worker' AND outcome='accepted' GROUP BY run, task) GROUP BY task_kind`,
  );
  const rungs = idx.query<{ rung: string; tokens: number }>(`SELECT escalation_rung AS rung, SUM(input_tokens + output_tokens) AS tokens FROM usage WHERE kind='run' AND role='worker' GROUP BY escalation_rung ORDER BY rung`);
  const trend = idx.query<{ day: string; tokens: number }>(`SELECT substr(e.ts, 1, 10) AS day, SUM(u.input_tokens + u.output_tokens) AS tokens FROM usage u JOIN events e ON e.seq = u.seq WHERE u.kind='run' GROUP BY day ORDER BY day DESC LIMIT 30`);
  const panel = vscode.window.createWebviewPanel("helicon.tokens", "Helicon Tokens", vscode.ViewColumn.Active, {});
  panel.webview.html = `<!doctype html><html><body style="font-family:var(--vscode-font-family);color:var(--vscode-foreground)">
<style>td{padding:2px 8px;font-size:12px}.n{text-align:right;font-variant-numeric:tabular-nums}.dim{opacity:.6}.bar{height:8px;background:var(--vscode-charts-blue)}</style>
<h2>Token usage</h2><p class="dim">Counts are real; their mapping to subscription quota is not published. Use them as relative cost. Quota pauses remain the authoritative limit.</p>
<p><b>Wasted</b> (rejected, rolled back, retried attempts): ${w.wasted.toLocaleString()} of ${w.total.toLocaleString()} (${w.total ? ((100 * w.wasted) / w.total).toFixed(1) : "0"}%)</p>
${table("By role", idx.tokensBy("role"))}${table("By model", idx.tokensBy("model"))}${table("By tier", idx.tokensBy("tier"))}${table("By family", idx.tokensBy("family"))}${table("By outcome", idx.tokensBy("outcome"))}${table("By tool that fed the context (per turn)", idx.query(`SELECT tool AS key, SUM(input_tokens) AS input, 0 AS output, SUM(cache_read_tokens) AS cache_read FROM usage WHERE kind='turn' AND tool IS NOT NULL GROUP BY tool ORDER BY input DESC LIMIT 20`))}
<h3>Cache-read ratio per role</h3><table>${cache.map((c) => `<tr><td>${esc(c.role)}</td><td class="n">${((c.ratio ?? 0) * 100).toFixed(0)}%</td></tr>`).join("")}</table>
<h3>Tokens per accepted task, by kind</h3><table>${perTask.map((p) => `<tr><td>${esc(p.task_kind)}</td><td class="n">${Math.round(p.avg).toLocaleString()}</td><td class="dim">${p.n} tasks</td></tr>`).join("")}</table>
<h3>Escalation cost per rung</h3><table>${rungs.map((r) => `<tr><td>rung ${esc(r.rung)}</td><td class="n">${Number(r.tokens).toLocaleString()}</td></tr>`).join("")}</table>
<h3>Trend (per day)</h3><table>${trend.map((t) => `<tr><td>${esc(t.day)}</td><td class="n">${Number(t.tokens).toLocaleString()}</td></tr>`).join("")}</table>
</body></html>`;
}
