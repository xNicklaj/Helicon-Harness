/** Webview HTML for the Studio feed. Kept free of `vscode` so tests can execute its script. */
export function html(showRaw: boolean): string {
  return /* html */ `<!doctype html><html><head><meta charset="utf-8">
<style>
  body { display: flex; flex-direction: column; min-height: 100vh; box-sizing: border-box; margin: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px; }
  #status { position: sticky; top: 0; z-index: 1; /* faded text (opacity < 1) would otherwise paint over it */ display: flex; gap: 8px; padding: 8px; margin-bottom: 8px; background: var(--vscode-editor-background); border: 2px solid var(--vscode-progressBar-background); border-radius: 4px; font-weight: 600; }
  #status[hidden] { display: none; }
  #status[data-state="waiting"] { border-color: var(--vscode-editorWarning-foreground); }
  #status[data-state="done"] { border-color: var(--vscode-testing-iconPassed); }
  #status[data-state="failed"] { border-color: var(--vscode-errorForeground); }
  #status-text { flex: 1; }
  #log { flex: 1; display: flex; flex-direction: column; gap: 14px; padding-bottom: 8px; }
  .msg { border-left: 3px solid var(--vscode-panel-border); padding: 4px 10px; }
  .msg, .approval { min-width: 0; line-height: 1.5; overflow-wrap: anywhere; }
  .agent > summary { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: inherit; }
  .step { margin: 4px 0; }
  .thinking { opacity: .65; font-style: italic; }
  .step pre { max-height: 30vh; overflow: auto; }
  p, ul, ol, pre { margin: 6px 0; }
  ul, ol { padding-left: 20px; } li { margin: 3px 0; }
  h3 { margin: 4px 0; font-size: 1.1em; }
  code { font-family: var(--vscode-editor-font-family); font-size: .92em; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background); border-radius: 3px; padding: 1px 4px; }
  pre { padding: 8px; overflow-x: auto; background: var(--vscode-textCodeBlock-background); border-radius: 4px; }
  pre code { padding: 0; background: none; overflow-wrap: normal; }
  .task { margin: 8px 0; padding: 6px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
  .chip { font-size: 11px; padding: 0 7px; border: 1px solid var(--vscode-panel-border); border-radius: 8px; }
  .dim { opacity: .65; font-size: 11px; }
  summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
  .verdict { margin-top: 4px; font-weight: 600; }
  .findings { list-style: none; padding: 0; }
  .findings li { margin: 8px 0; padding-left: 10px; border-left: 2px solid var(--vscode-panel-border); }
  .sev { font-size: 11px; font-weight: 600; text-transform: uppercase; }
  .question { display: block; margin: 8px 0; }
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
  button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  #raw-toggle { display: block; padding: 8px 0; cursor: pointer; }
  .bad { color: var(--vscode-errorForeground); } .good { color: var(--vscode-testing-iconPassed); } .warn { color: var(--vscode-editorWarning-foreground); }
  #composer { position: sticky; bottom: 0; margin: 0 -12px; padding: 8px 12px; background: var(--vscode-editor-background); border-top: 1px solid var(--vscode-panel-border); }
  #box { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 6px; }
  #box:focus-within { border-color: var(--vscode-focusBorder); }
  #box textarea { margin: 0; border: 0; background: transparent; }
  #box textarea:focus-visible { outline: none; }
  #attachments { display: flex; flex-wrap: wrap; gap: 8px; max-height: 35vh; overflow-y: auto; list-style: none; margin: 0; padding: 0; font-size: 11px; }
  #attachments:not(:empty) { padding: 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  #attachments li { position: relative; display: flex; flex-direction: column; width: 132px; padding: 6px; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .thumb, .thumb:hover { display: flex; align-items: center; justify-content: center; height: 88px; margin: 0; padding: 0; overflow: hidden; font-size: 28px; color: var(--vscode-foreground); background: var(--vscode-textCodeBlock-background); border: 0; border-radius: 4px; }
  .thumb:disabled { opacity: 1; }
  .thumb img { max-width: 100%; max-height: 100%; }
  .name { margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dims { opacity: .65; min-height: 1.3em; }
  .remove { position: absolute; top: 2px; right: 2px; margin: 0; padding: 0 7px; opacity: 0; }
  #attachments li:hover .remove, #attachments li:focus-within .remove { opacity: 1; }
  #viewer { max-width: 92vw; padding: 8px; text-align: right; color: var(--vscode-foreground); background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  #viewer img { display: block; max-width: 100%; max-height: 80vh; }
  #viewer::backdrop { background: rgba(0, 0, 0, .65); }
  .recap { min-width: 0; margin-top: 8px; }
  .recap .bar { display: flex; height: 10px; overflow: hidden; border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-editor-background); }
  .recap .seg { display: block; height: 100%; }
  /* One theme color at four strengths, so the steps differ in lightness in light and dark themes alike. */
  .recap .s-models { background: color-mix(in srgb, var(--vscode-foreground) 80%, var(--vscode-editor-background)); }
  .recap .s-tests { background: color-mix(in srgb, var(--vscode-foreground) 55%, var(--vscode-editor-background)); }
  .recap .s-you { background: color-mix(in srgb, var(--vscode-foreground) 32%, var(--vscode-editor-background)); }
  .recap .s-other { background: color-mix(in srgb, var(--vscode-foreground) 14%, var(--vscode-editor-background)); }
  .recap .s-stage { background: var(--vscode-progressBar-background); }
  .recap .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; list-style: none; padding: 0; }
  .recap .swatch { display: inline-block; width: 10px; height: 10px; margin-right: 5px; border: 1px solid var(--vscode-panel-border); border-radius: 2px; }
  .recap .stages { list-style: none; padding: 0; }
  .recap .stage { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(40px, 1fr) auto; gap: 8px; align-items: center; margin: 3px 0; overflow-wrap: anywhere; }
  .recap .stage .bar { height: 6px; }
  .recap .scroll { max-width: 100%; overflow-x: auto; }
  .recap table { border-collapse: collapse; font-size: 12px; }
  .recap th, .recap td { padding: 2px 10px 2px 0; text-align: left; vertical-align: top; }
  .recap th { border-bottom: 1px solid var(--vscode-panel-border); }
  .recap .num { text-align: right; white-space: nowrap; }
  .recap .timeline { padding-left: 20px; }
  .recap .scroll:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
</style></head><body class="${showRaw ? "showraw" : ""}">
<label id="raw-toggle"><input type="checkbox" id="raw" ${showRaw ? "checked" : ""}>Show raw</label>
<div id="status" hidden><span id="status-icon" aria-hidden="true"></span><span id="status-text" role="status"></span><span id="status-time"></span></div>
<div id="log"></div>
<div id="composer"><div id="box"><ul id="attachments" aria-label="Attached files"></ul><textarea id="prompt" rows="3" placeholder="Send any prompt..." aria-label="Request"></textarea></div>
<button id="attach" class="secondary" aria-label="Attach files">Attach files</button><button id="send">Start run</button><button id="cancel" class="secondary">Cancel run</button></div>
<dialog id="viewer" aria-label="Image preview"><img id="viewer-img" alt="Attached image"><button class="secondary">Close</button></dialog>
<script>
const vscode = acquireVsCodeApi();
const log = document.getElementById('log');
document.getElementById('raw').onchange = (e) => document.body.classList.toggle('showraw', e.target.checked);
let attachments = [];
function renderAttachments() {
  const list = document.getElementById('attachments');
  list.innerHTML = attachments.map((a, i) => '<li title="' + esc(a.path) + '"><button class="thumb" data-view="' + i + '"' + (a.preview ? ' aria-label="Preview ' + esc(a.name) + '"><img src="' + esc(a.preview) + '" alt="">' : ' disabled aria-hidden="true">📄') + '</button><span class="name">' + esc(a.name) + '</span><span class="dims"></span><button class="secondary remove" data-remove="' + i + '" aria-label="Remove ' + esc(a.name) + '">×</button></li>').join('');
  list.querySelectorAll('img').forEach((img) => img.onload = () => { img.closest('li').querySelector('.dims').textContent = img.naturalWidth + '×' + img.naturalHeight; });
  list.querySelectorAll('[data-view]').forEach((b) => b.onclick = () => { document.getElementById('viewer-img').src = attachments[Number(b.dataset.view)].preview; document.getElementById('viewer').showModal(); });
  list.querySelectorAll('[data-remove]').forEach((b) => b.onclick = () => { for (const a of attachments.splice(Number(b.dataset.remove), 1)) vscode.postMessage({ type: 'discard', path: a.path }); renderAttachments(); });
}
document.getElementById('viewer').onclick = () => document.getElementById('viewer').close();
document.getElementById('attach').onclick = () => vscode.postMessage({ type: 'attach' });
document.getElementById('prompt').addEventListener('paste', async (e) => {
  const images = [...e.clipboardData.items].filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
  if (!images.length || e.clipboardData.types.includes('text/plain')) return; // text pastes as usual, even when it comes with a picture of itself
  e.preventDefault();
  for (const f of images) vscode.postMessage({ type: 'paste', data: new Uint8Array(await f.arrayBuffer()) });
});
document.getElementById('send').onclick = () => { const p = document.getElementById('prompt'); if (p.value.trim()) { vscode.postMessage({ type: 'start', prompt: p.value, attachments: attachments.map((a) => a.path) }); attachments = []; renderAttachments(); } p.value=''; };
document.getElementById('cancel').onclick = () => vscode.postMessage({ type: 'cancel' });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Follow new content only for a reader who is already at the bottom.
const atBottom = () => window.innerHeight + window.scrollY >= document.body.scrollHeight - 30;
const toBottom = () => window.scrollTo(0, document.body.scrollHeight);
function add(el) { const follow = atBottom(); log.appendChild(el); if (follow) toBottom(); }
const blocks = new Map();
function elapsed(from, to) {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function showAgent(u) { // u.head and each step's html come escaped from live.ts
  let b = blocks.get(u.agent);
  if (!b) {
    const make = (tag, parent) => { const x = document.createElement(tag); if (parent) parent.appendChild(x); return x; };
    const el = make('details'); el.className = 'msg agent'; el.open = !u.end;
    const summary = make('summary', el);
    b = { el, head: make('span', summary), time: make('span', summary), list: make('div', el), steps: new Map(), done: !!u.end };
    b.time.className = 'meta';
    blocks.set(u.agent, b);
    log.appendChild(el);
  }
  b.since = u.since; b.end = u.end;
  b.head.innerHTML = u.head;
  for (const s of u.steps) {
    let x = b.steps.get(s.id);
    if (!x) { x = document.createElement('div'); x.className = 'step'; b.steps.set(s.id, x); b.list.appendChild(x); }
    x.innerHTML = s.html;
  }
  for (const id of u.dropped) { const x = b.steps.get(id); if (x) { x.remove(); b.steps.delete(id); } }
  if (u.end && !b.done) { b.done = true; b.el.open = false; } // collapse once; the reader may reopen it
}
function wire(box, e) {
  const d = e.data;
  const disable = () => box.querySelectorAll('button').forEach((x) => x.disabled = true);
  box.querySelectorAll('[data-choice]').forEach((b) => b.onclick = () => {
    if (d.kind === 'questions') { const answers = {}; box.querySelectorAll('[data-q]').forEach((i) => answers[i.dataset.q] = i.value); vscode.postMessage({ type: 'answer', approvalId: d.approvalId, answers }); }
    else vscode.postMessage({ type: 'approve', approvalId: d.approvalId, choice: b.dataset.choice === 'approve' ? undefined : b.dataset.choice });
    disable();
  });
  const deny = box.querySelector('[data-deny]'); if (deny) deny.onclick = () => { vscode.postMessage({ type: 'deny', approvalId: d.approvalId, feedback: box.querySelector('textarea').value }); disable(); };
  const diff = box.querySelector('[data-diff]'); if (diff) diff.onclick = () => vscode.postMessage({ type: 'diff', base: d.base, integration: d.integration });
  const done = box.querySelector('[data-done]'); if (done) done.onclick = () => { vscode.postMessage({ type: 'editorDone', approvalId: d.approvalId }); done.disabled = true; };
}
let status = {};
const ICONS = { working: '⟳', waiting: '●', done: '✓', failed: '✗' };
function tick() {
  for (const b of blocks.values()) b.time.textContent = elapsed(b.since, b.end || Date.now());
  const s = status.since ? Math.max(0, Math.floor((Date.now() - status.since) / 1000)) : null;
  document.getElementById('status-time').textContent = s === null ? '' : elapsed(0, s * 1000);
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
  if (m.data.type === 'live') { const follow = atBottom(); m.data.blocks.forEach(showAgent); tick(); if (follow) toBottom(); return; }
  if (m.data.type === 'attached') { for (const f of m.data.files) if (!attachments.some((a) => a.path === f.path)) attachments.push(f); return renderAttachments(); }
  const { event: e, html } = m.data; if (!e || !html) return; // html comes escaped from render.ts
  const el = document.createElement('div');
  el.className = e.type === 'approval.requested' || e.type === 'editor.action_required' ? 'approval' : 'msg';
  el.innerHTML = html;
  wire(el, e);
  add(el);
});
</script></body></html>`;
}
