import * as vscode from "vscode";
import type { HarnessEvent } from "@helicon/core";
import type { HarnessSession } from "./session.js";

/**
 * Studio feed (§2b): run events as messages from the team, with approval
 * controls. Every message has a "show raw" view of its underlying event.
 */
export class FeedPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private subs: vscode.Disposable[] = [];

  constructor(private session: HarnessSession) {
    this.subs.push(session.onEvent((e) => this.post(e)));
  }

  show(): void {
    if (this.panel) return this.panel.reveal();
    this.panel = vscode.window.createWebviewPanel("helicon.feed", "Helicon Studio", vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = html(vscode.workspace.getConfiguration("helicon").get("showRaw", false));
    this.panel.onDidDispose(() => (this.panel = undefined));
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    for (const e of this.session.events) this.post(e);
  }

  private post(e: HarnessEvent): void {
    void this.panel?.webview.postMessage({ type: "event", event: e });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    const bus = this.session.harness.bus;
    switch (m.type) {
      case "start":
        await this.session.start(String(m.prompt)).catch((e) => vscode.window.showErrorMessage(String(e.message ?? e)));
        break;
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
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 12px; }
  #log { display: flex; flex-direction: column; gap: 6px; padding-bottom: 120px; }
  .msg { border-left: 3px solid var(--vscode-panel-border); padding: 4px 8px; }
  .who { font-weight: 600; } .meta { opacity: .65; font-size: 11px; margin-left: 6px; }
  .label { font-size: 11px; text-transform: uppercase; opacity: .7; letter-spacing: .05em; }
  .label small { text-transform: none; }
  .raw { display: none; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); font-size: 11px; opacity: .8; }
  .showraw .raw { display: block; }
  .approval { border: 1px solid var(--vscode-focusBorder); padding: 8px; border-radius: 4px; }
  button { margin: 4px 4px 0 0; } textarea, input { width: 100%; box-sizing: border-box; }
  .bad { color: var(--vscode-errorForeground); } .good { color: var(--vscode-testing-iconPassed); }
  #composer { position: fixed; bottom: 0; left: 0; right: 0; padding: 8px 12px; background: var(--vscode-editor-background); border-top: 1px solid var(--vscode-panel-border); }
</style></head><body class="${showRaw ? "showraw" : ""}">
<label><input type="checkbox" id="raw" ${showRaw ? "checked" : ""} style="width:auto"> show raw</label>
<div id="log"></div>
<div id="composer"><textarea id="prompt" rows="3" placeholder="Describe what you want built…"></textarea>
<button id="send">Start run</button><button id="cancel">Cancel run</button></div>
<script>
const vscode = acquireVsCodeApi();
const log = document.getElementById('log');
document.getElementById('raw').onchange = (e) => document.body.classList.toggle('showraw', e.target.checked);
document.getElementById('send').onclick = () => { const p = document.getElementById('prompt'); if (p.value.trim()) vscode.postMessage({ type: 'start', prompt: p.value }); p.value=''; };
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
    + (d.final_review ? (d.final_review.findings || []).map((f) => '<div>[' + esc(f.severity) + '] ' + esc(f.rationale) + '</div>').join('') : '') + '<div class="meta">tokens ' + d.tokens.total + ', wasted ' + d.tokens.wasted + '</div><button data-diff>Open diff</button>';
  else if (d.kind === 'questions') h += d.questions.map((q) => '<div>' + esc(q.question) + '<input data-q="' + esc(q.id) + '" placeholder="' + esc((q.options || []).join(' / ')) + '"></div>').join('');
  else h += '<div>' + esc(d.message) + '</div>';
  h += '<textarea placeholder="feedback (optional)"></textarea>';
  const choices = d.kind === 'questions' ? ['answer'] : d.kind === 'plan' ? ['approve'] : (d.choices || ['ok']);
  h += choices.map((c) => '<button data-choice="' + esc(c) + '">' + esc(c) + '</button>').join('') + (d.kind === 'plan' || d.kind === 'result' ? '<button data-deny>reject / revise</button>' : '');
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
window.addEventListener('message', (m) => {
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
