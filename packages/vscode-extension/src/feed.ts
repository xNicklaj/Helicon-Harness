import * as vscode from "vscode";
import type { HarnessEvent } from "@helicon/core";
import type { HarnessSession } from "./session.js";
import { RunStatus } from "./status.js";

/**
 * Studio feed (§2b): run events as messages from the team, with approval
 * controls. Every message has a "show raw" view of its underlying event.
 */
export class FeedPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private subs: vscode.Disposable[] = [];
  private status = new RunStatus();

  constructor(private session: HarnessSession) {
    this.subs.push(
      session.onEvent((e) => {
        this.status.apply(e);
        this.post(e);
        this.postStatus();
      }),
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
  }

  private postStatus(): void {
    void this.panel?.webview.postMessage({ type: "status", status: this.status.current });
  }

  private post(e: HarnessEvent): void {
    void this.panel?.webview.postMessage({ type: "event", event: e });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    const bus = this.session.harness.bus;
    switch (m.type) {
      case "start": {
        const attachments = Array.isArray(m.attachments) ? m.attachments.filter((a): a is string => typeof a === "string") : [];
        await this.session.start(String(m.prompt), attachments).catch((e) => vscode.window.showErrorMessage(String(e.message ?? e)));
        break;
      }
      case "attach": {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: true });
        if (picked?.length) void this.panel?.webview.postMessage({ type: "attached", paths: picked.map((u) => u.fsPath) });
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
    }
  }

  dispose(): void {
    this.panel?.dispose();
    for (const s of this.subs) s.dispose();
  }
}

function html(showRaw: boolean): string {
  return /* html */ `<!doctype html><html><head><meta charset="utf-8">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px; }
  #status { position: sticky; top: 0; display: flex; gap: 8px; padding: 8px; margin-bottom: 8px; background: var(--vscode-editor-background); border: 2px solid var(--vscode-progressBar-background); border-radius: 4px; font-weight: 600; }
  #status[hidden] { display: none; }
  #status[data-state="waiting"] { border-color: var(--vscode-editorWarning-foreground); }
  #status[data-state="done"] { border-color: var(--vscode-testing-iconPassed); }
  #status[data-state="failed"] { border-color: var(--vscode-errorForeground); }
  #status-text { flex: 1; }
  #log { display: flex; flex-direction: column; gap: 6px; padding-bottom: 120px; }
  .msg { border-left: 3px solid var(--vscode-panel-border); padding: 4px 8px; }
  .who { font-weight: 600; } .meta { opacity: .65; font-size: 11px; margin-left: 6px; }
  .label { font-size: 11px; text-transform: uppercase; opacity: .7; letter-spacing: .05em; }
  .label small { text-transform: none; }
  .raw { display: none; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); font-size: 11px; opacity: .8; }
  .showraw .raw { display: block; }
  .approval { border: 1px solid var(--vscode-focusBorder); padding: 8px; border-radius: 4px; }
  button { font: inherit; margin: 6px 6px 0 0; padding: 4px 14px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: .4; cursor: default; }
  textarea, input:not([type="checkbox"]) { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; padding: 4px 6px; font: inherit; resize: vertical; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
  ::placeholder { color: var(--vscode-input-placeholderForeground); }
  input[type="checkbox"] { appearance: none; width: 16px; height: 16px; margin: 0 6px 0 0; vertical-align: text-bottom; background: var(--vscode-checkbox-background); border: 1px solid var(--vscode-checkbox-border); border-radius: 3px; cursor: pointer; }
  input[type="checkbox"]:checked::after { content: "✓"; display: block; text-align: center; line-height: 14px; color: var(--vscode-checkbox-foreground); }
  button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  #raw-toggle { display: block; padding: 8px 0; cursor: pointer; }
  .bad { color: var(--vscode-errorForeground); } .good { color: var(--vscode-testing-iconPassed); }
  #composer { position: fixed; bottom: 0; left: 0; right: 0; padding: 8px 12px; background: var(--vscode-editor-background); border-top: 1px solid var(--vscode-panel-border); }
  #attachments { list-style: none; margin: 0; padding: 0; font-size: 11px; }
  #attachments:not(:empty) { margin-bottom: 4px; }
  #attachments li { display: flex; align-items: center; gap: 6px; }
  #attachments li span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #attachments button { margin: 0; padding: 0 6px; }
</style></head><body class="${showRaw ? "showraw" : ""}">
<label id="raw-toggle"><input type="checkbox" id="raw" ${showRaw ? "checked" : ""}>Show raw</label>
<div id="status" hidden><span id="status-icon" aria-hidden="true"></span><span id="status-text" role="status"></span><span id="status-time"></span></div>
<div id="log"></div>
<div id="composer"><ul id="attachments" aria-label="Attached files"></ul><textarea id="prompt" rows="3" placeholder="Describe what you want built…" aria-label="Request"></textarea>
<button id="attach" class="secondary" aria-label="Attach files">Attach files</button><button id="send">Start run</button><button id="cancel" class="secondary">Cancel run</button></div>
<script>
const vscode = acquireVsCodeApi();
const log = document.getElementById('log');
document.getElementById('raw').onchange = (e) => document.body.classList.toggle('showraw', e.target.checked);
let attachments = [];
function renderAttachments() {
  const list = document.getElementById('attachments');
  list.innerHTML = attachments.map((p, i) => '<li><span>' + esc(p) + '</span><button class="secondary" data-remove="' + i + '" aria-label="Remove attachment">×</button></li>').join('');
  list.querySelectorAll('[data-remove]').forEach((b) => b.onclick = () => { attachments.splice(Number(b.dataset.remove), 1); renderAttachments(); });
}
document.getElementById('attach').onclick = () => vscode.postMessage({ type: 'attach' });
document.getElementById('send').onclick = () => { const p = document.getElementById('prompt'); if (p.value.trim()) { vscode.postMessage({ type: 'start', prompt: p.value, attachments }); attachments = []; renderAttachments(); } p.value=''; };
document.getElementById('cancel').onclick = () => vscode.postMessage({ type: 'cancel' });
const LABELS = { 'route.decided': ['Council', 'routing'], 'scan.completed': ['Council', 'project scan'], 'plan.proposed': ['Council', 'planning'],
  'escalation': ['Calling on an elder', 'escalation to a stronger model'], 'final_review.completed': ['Chorus', 'final review vs your request'],
  'run.rolled_back': ['Tragedy', 'run rolled back'], 'quota.paused': ['Resting', 'quota paused'] };
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function text(e) {
  const d = e.data;
  switch (e.type) {
    case 'run.started': return 'Run started: ' + d.prompt;
    case 'route.decided': return d.complexity + ' request, planning on ' + d.planning_tier + ': ' + d.rationale;
    case 'scan.completed': return (d.cached ? '(cached) ' : '') + d.summary;
    case 'plan.proposed': return d.tasks ? d.tasks.length + ' task(s): ' + d.tasks.map((t) => t.id + ' ' + t.goal).join('; ') : JSON.stringify(d).slice(0, 300);
    case 'plan.reviewed': return d.findings.length + ' finding(s): ' + d.summary;
    case 'review.verdict': return (d.verdict === 'accept' ? '✓ accepted: ' : '✗ rejected: ') + d.summary + (d.findings || []).map((f) => '\\n• [' + f.severity + '] ' + (f.file ? f.file + ': ' : '') + f.rationale).join('');
    case 'task.finished': return e.task + ': ' + d.status + (d.reason ? ' (' + d.reason + ')' : '');
    case 'attempt.started': return e.task + ' attempt ' + e.attempt + ' on ' + d.family + '/' + d.tier + ' (' + d.effort + ')';
    case 'preset.ran': return d.preset + ': exit ' + d.exit_code;
    case 'escalation': return e.task + ': ' + d.from.tier + ' → ' + d.to.family + '/' + d.to.tier + ' (' + d.reason + ')';
    case 'studio.message': return d.text || d.message;
    case 'final_review.completed': return d.verdict + ': ' + d.summary;
    case 'run.promoted': return 'Promoted ' + d.target + ' → ' + String(d.sha).slice(0, 10);
    case 'run.finished': return 'Run finished: ' + d.status;
    case 'warning': case 'error': return d.message;
    case 'cli.exited': return d.status === 'ok' ? null : d.cli + ' ' + d.role + ': ' + d.status + ' ' + (d.error || '');
    default: return null;
  }
}
function who(e) { const d = e.data; if (d.persona) return d.persona; if (e.type === 'studio.message') return d.persona; if (e.actor === 'user') return 'You (the Oracle)'; if (e.actor === 'harness') return 'Hermes'; return e.actor.replace('agent:', ''); }
function add(el) { log.appendChild(el); window.scrollTo(0, document.body.scrollHeight); }
function approval(e) {
  const d = e.data, box = document.createElement('div'); box.className = 'approval';
  let h = '<div class="label">Your decision</div>';
  if (d.kind === 'plan') h += '<b>Plan</b><ol>' + d.tasks.map((t) => '<li><b>' + esc(t.id) + '</b> [' + esc(t.kind) + '] ' + esc(t.goal) + '<br><small>accept: ' + esc(t.acceptance_criteria.join('; ')) + (t.depends_on.length ? ' · after ' + esc(t.depends_on.join(', ')) : '') + '</small></li>').join('') + '</ol>'
    + (d.unresolved || []).map((f) => '<div class="bad">unresolved: ' + esc(f.rationale) + '</div>').join('');
  else if (d.kind === 'result') h += '<b>Result</b><ul>' + d.tasks.map((t) => '<li>' + esc(t.id) + ': ' + esc(t.outcome) + '</li>').join('') + '</ul><div>' + esc(d.files.join(', ')) + '</div>'
    + (d.final_review ? (d.final_review.findings || []).map((f) => '<div>[' + esc(f.severity) + '] ' + esc(f.rationale) + '</div>').join('') : '') + '<div class="meta">tokens ' + d.tokens.total + ', wasted ' + d.tokens.wasted + '</div><button class="secondary" data-diff>Open diff</button>';
  else if (d.kind === 'questions') h += d.questions.map((q) => '<div>' + esc(q.question) + '<input data-q="' + esc(q.id) + '" placeholder="' + esc((q.options || []).join(' / ')) + '"></div>').join('');
  else h += '<div>' + esc(d.message) + '</div>';
  h += '<textarea placeholder="feedback (optional)"></textarea>';
  const choices = d.kind === 'questions' ? ['answer'] : d.kind === 'plan' ? ['approve'] : (d.choices || ['ok']).filter((c) => d.kind !== 'result' || c !== 'reject'); // the deny button is the reject: it carries the feedback
  h += choices.map((c, i) => '<button' + (i ? ' class="secondary"' : '') + ' data-choice="' + esc(c) + '">' + esc(c) + '</button>').join('') + (d.kind === 'plan' || d.kind === 'result' ? '<button class="secondary" data-deny>' + (d.kind === 'plan' ? 'reject / revise' : 'reject') + '</button>' : '');
  box.innerHTML = h;
  box.querySelectorAll('[data-choice]').forEach((b) => b.onclick = () => {
    if (d.kind === 'questions') { const answers = {}; box.querySelectorAll('[data-q]').forEach((i) => answers[i.dataset.q] = i.value); vscode.postMessage({ type: 'answer', approvalId: d.approvalId, answers }); }
    else vscode.postMessage({ type: 'approve', approvalId: d.approvalId, choice: b.dataset.choice === 'approve' ? undefined : b.dataset.choice });
    box.querySelectorAll('button').forEach((x) => x.disabled = true);
  });
  const deny = box.querySelector('[data-deny]'); if (deny) deny.onclick = () => { vscode.postMessage({ type: 'deny', approvalId: d.approvalId, feedback: box.querySelector('textarea').value }); box.querySelectorAll('button').forEach((x) => x.disabled = true); };
  const diff = box.querySelector('[data-diff]'); if (diff) diff.onclick = () => vscode.postMessage({ type: 'diff', base: d.base, integration: d.integration });
  return box;
}
let status = {};
const ICONS = { working: '⟳', waiting: '●', done: '✓', failed: '✗' };
function tick() {
  const s = status.since ? Math.max(0, Math.floor((Date.now() - status.since) / 1000)) : null;
  document.getElementById('status-time').textContent = s === null ? '' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
setInterval(tick, 1000);
function showStatus(s) {
  status = s;
  const box = document.getElementById('status'); box.hidden = s.state === 'idle'; box.dataset.state = s.state;
  document.getElementById('status-icon').textContent = ICONS[s.state] || '';
  const t = document.getElementById('status-text'); if (t.textContent !== s.text) t.textContent = s.text;
  tick();
}
window.addEventListener('message', (m) => {
  if (m.data.type === 'status') return showStatus(m.data.status);
  if (m.data.type === 'attached') { for (const p of m.data.paths) if (!attachments.includes(p)) attachments.push(p); return renderAttachments(); }
  const e = m.data.event; if (!e) return;
  if (e.type === 'approval.requested') return add(approval(e));
  if (e.type === 'editor.action_required') { const b = document.createElement('div'); b.className = 'approval'; b.innerHTML = '<div class="label">Editor action needed</div>' + esc(e.data.message) + '<br><button>Done</button>'; b.querySelector('button').onclick = () => { vscode.postMessage({ type: 'editorDone', approvalId: e.data.approvalId }); b.querySelector('button').disabled = true; }; return add(b); }
  const t = text(e); if (!t) return;
  const el = document.createElement('div'); el.className = 'msg';
  const lab = LABELS[e.type];
  el.innerHTML = (lab ? '<div class="label">' + lab[0] + ' <small>· ' + lab[1] + '</small></div>' : '') + '<span class="who">' + esc(who(e)) + '</span><span class="meta">' + esc([e.data.model || (e.data.reviewer && e.data.reviewer.model), e.data.effort, e.task].filter(Boolean).join(' · ')) + '</span><div style="white-space:pre-wrap">' + esc(t) + '</div><div class="raw">' + esc(JSON.stringify(e, null, 2)) + '</div>';
  add(el);
});
</script></body></html>`;
}
