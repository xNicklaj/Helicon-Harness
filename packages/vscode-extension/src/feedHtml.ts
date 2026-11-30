import { ANTIGRAVITY_ICON, CLAUDE_ICON, SETTINGS_ICON } from "./icons.js";

/** Webview HTML for the Studio feed. Kept free of `vscode` so tests can execute its script. */
export function html(showRaw: boolean, sidebarWidth?: number): string {
  return /* html */ `<!doctype html><html><head><meta charset="utf-8">
<style>
  body { display: flex; height: 100vh; box-sizing: border-box; margin: 0; padding: 0; overflow: hidden; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  #sidebar, #main { display: flex; flex-direction: column; min-height: 0; box-sizing: border-box; overflow: hidden; border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); border-radius: 16px; }
  #sidebar { flex: 0 0 clamp(180px, 25%, 334px); min-width: 180px; max-width: 60%; overflow-y: auto; background: var(--vscode-sideBar-background); }
  #main { flex: 1; min-width: 0; }
  /* The gap between the two panels is the drag handle. */
  #resizer { flex: 0 0 4px; position: relative; z-index: 2; cursor: col-resize; touch-action: none; border-radius: 2px; }
  #resizer::after { content: ""; position: absolute; inset: 0 -3px; } /* easier to grab than it looks */
  #resizer:hover, #resizer:active { background: var(--vscode-sash-hoverBorder, var(--vscode-focusBorder)); }
  #resizer:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #sidebar nav { display: flex; flex-direction: column; gap: 4px; padding: 12px 8px; border-bottom: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
  #sidebar nav button { flex: none; height: 32px; margin: 0; padding: 0 8px; text-align: left; font-size: 20px; color: var(--vscode-foreground); background: transparent; border: 0; border-radius: 4px; }
  #sidebar nav button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  #tasks { flex: none; border-bottom: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
  #agents { display: flex; flex-direction: column; flex: 1; min-height: 120px; }
  #tasks summary, #agents header { flex: none; display: flex; align-items: center; justify-content: space-between; height: 47px; padding: 0 12px 0 16px; }
  #tasks summary { padding-right: 17px; color: var(--vscode-foreground); }
  #tasks summary::before { content: none; } /* its chevron sits on the right, under the gear */
  #tasks summary::after { content: ""; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(-45deg); transition: transform .2s ease; }
  #tasks[open] summary::after { transform: rotate(45deg); }
  #tasks h2, #agents h2 { margin: 0; font-size: 20px; font-weight: normal; }
  #task-list { max-height: 30vh; }
  #agent-list { flex: 1; min-height: 0; }
  #task-list, #agent-list { overflow-y: auto; display: flex; flex-direction: column; gap: 10px; list-style: none; margin: 0; padding: 8px 16px; }
  #task-list li, #agent-list li { margin: 0; padding: 8px 13px; }
  #task-list .empty { font-size: 12px; color: var(--vscode-descriptionForeground); }
  #task-list .task-goal, #agent-list .agent-name { display: block; font-size: 16px; }
  #task-list .info, #agent-list .agent-info { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  #sidebar .state { white-space: nowrap; }
  #sidebar .state::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 4px; border: 1px solid currentColor; border-radius: 50%; }
  #sidebar .state[data-state="Working"] { color: var(--vscode-progressBar-background); }
  #sidebar .state[data-state="Working"]::before, #sidebar .state[data-state="Done"]::before, #sidebar .state[data-state="Failed"]::before { background: currentColor; }
  /* The lists are redrawn during a run; --phase keeps each new circle in step instead of restarting the pulse. */
  #sidebar .state[data-state="Working"]::before { animation: pulse 1.6s ease-out var(--phase, 0s) infinite; }
  @keyframes pulse { from { box-shadow: 0 0 0 0 currentColor; } 70%, to { box-shadow: 0 0 0 5px transparent; } }
  #sidebar .state[data-state="Done"] { color: var(--vscode-testing-iconPassed); }
  #sidebar .state[data-state="Failed"] { color: var(--vscode-errorForeground); }
  #sidebar .state[data-state="Limit reached"] { color: var(--vscode-editorWarning-foreground); }
  #agent-list .ctx { display: flex; align-items: center; gap: 12px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  #agent-list .meter { flex: 1; height: 10px; overflow: hidden; border-radius: 16px; background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); }
  #agent-list .meter span { display: block; height: 100%; border-radius: 16px; background: var(--vscode-descriptionForeground); }
  #agent-list .pct { min-width: 52px; text-align: right; white-space: nowrap; }
  #sidebar #roles { display: flex; margin: 0; padding: 4px; color: var(--vscode-foreground); background: transparent; border: 0; }
  #sidebar #roles:hover { background: var(--vscode-toolbar-hoverBackground); }
  #scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 0 12px; }
  #status { position: sticky; top: 0; z-index: 1; /* faded text (opacity < 1) would otherwise paint over it */ display: flex; gap: 8px; padding: 8px; margin: 8px 0; background: var(--vscode-editor-background); border: 2px solid var(--vscode-progressBar-background); border-radius: 4px; font-weight: 600; }
  #status[hidden] { display: none; }
  #status[data-state="waiting"] { border-color: var(--vscode-editorWarning-foreground); }
  #status[data-state="done"] { border-color: var(--vscode-testing-iconPassed); }
  #status[data-state="failed"] { border-color: var(--vscode-errorForeground); }
  #status-text { flex: 1; }
  #log { display: flex; flex-direction: column; gap: 14px; padding-bottom: 8px; }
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
  summary { cursor: pointer; color: var(--vscode-textLink-foreground); list-style: none; }
  /* Every collapsible area slides open and shut, and its chevron turns with it. */
  details { interpolate-size: allow-keywords; }
  details::details-content { block-size: 0; overflow: clip; transition: block-size .2s ease, content-visibility .2s allow-discrete; }
  details[open]::details-content { block-size: auto; }
  summary::before { content: ""; display: inline-block; width: 5px; height: 5px; margin: 0 8px 2px 2px; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(-45deg); transition: transform .2s ease; }
  details[open] > summary::before { transform: rotate(45deg); }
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
  .bad { color: var(--vscode-errorForeground); } .good { color: var(--vscode-testing-iconPassed); } .warn { color: var(--vscode-editorWarning-foreground); }
  #composer { position: relative; padding: 8px 12px 12px; border-top: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); }
  #box { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 8px; }
  #box:focus-within { border-color: var(--vscode-focusBorder); }
  /* composer */
  #box textarea { margin: 0; border: 0; background: transparent; resize: none; max-height: 40vh; overflow-y: auto; }
  #box textarea:focus-visible { outline: none; }
  #attachments { display: flex; flex-wrap: wrap; gap: 6px; max-height: 25vh; overflow-y: auto; list-style: none; margin: 0; padding: 0; font-size: 11px; }
  #attachments:not(:empty) { padding: 6px 8px 0; }
  #attachments li { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; padding: 2px 4px; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  #composer button { margin: 0; }
  #composer .thumb, #composer .thumb:hover { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; overflow: hidden; font-size: 14px; color: var(--vscode-foreground); background: var(--vscode-textCodeBlock-background); border: 0; border-radius: 3px; }
  #composer .thumb:disabled { opacity: 1; }
  .thumb img { max-width: 100%; max-height: 100%; }
  .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dims { opacity: .65; white-space: nowrap; }
  #composer .remove { display: flex; padding: 3px; color: var(--vscode-foreground); background: transparent; border: 0; }
  #composer .remove:hover { background: var(--vscode-toolbar-hoverBackground); }
  #toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 6px 6px; }
  #toolbar .grp { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  #composer .tool { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 26px; padding: 0 8px; font-size: 12px; color: var(--vscode-foreground); background: transparent; border: 1px solid var(--vscode-button-border, transparent); border-radius: 6px; }
  #composer .tool:hover { background: var(--vscode-toolbar-hoverBackground); }
  #composer #mcpbtn { height: 24px; padding: 0 10px; border-radius: 12px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  #composer #mcpbtn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  #mcpmenu { position: absolute; bottom: 100%; left: 12px; box-sizing: border-box; max-width: calc(100% - 24px); max-height: 40vh; overflow-y: auto; padding: 6px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  #mcpmenu[hidden] { display: none; }
  #mcpmenu label { display: flex; align-items: center; gap: 4px; padding: 3px 4px; border-radius: 3px; cursor: pointer; }
  #mcpmenu label:hover { background: var(--vscode-toolbar-hoverBackground); }
  #mcpmenu .name { flex: 1; margin-right: 12px; }
  #mcpmenu .clis { display: flex; gap: 4px; }
  #mcpmenu p { margin: 3px 4px; font-size: 11px; opacity: .65; }
  #composer #rawbtn[aria-pressed="true"] { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  /* Two ids: these must outrank the .tool pill style above. */
  #composer #action { width: 28px; height: 28px; min-width: 0; padding: 0; border-radius: 4px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 1px solid var(--vscode-button-border, transparent); }
  #composer #action[data-mode="start"]:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  #composer #action[data-mode="start"]:disabled { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border-color: var(--vscode-button-border, var(--vscode-panel-border)); }
  #composer #action[data-mode="cancel"] { background: var(--vscode-errorForeground); }
  #composer svg { width: 16px; height: 16px; fill: currentColor; }
  #composer .remove svg { width: 12px; height: 12px; }
  /* end composer */
  #viewer { max-width: 92vw; padding: 8px; text-align: right; color: var(--vscode-foreground); background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  #viewer img { display: block; max-width: 100%; max-height: 80vh; }
  #viewer::backdrop { background: rgba(0, 0, 0, .65); }
  .recap { display: flex; flex-direction: column; gap: 12px; max-width: 560px; min-width: 0; margin-top: 8px; padding: 12px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; font-variant-numeric: tabular-nums; }
  .recap section { border-top: 1px solid var(--vscode-panel-border); padding-top: 8px; }
  .recap h4 { margin: 0 0 4px; font-size: 12px; }
  .recap .head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 4px 12px; }
  .recap .total { font-size: 22px; font-weight: 600; line-height: 1.2; }
  .recap .bar { display: flex; gap: 2px; height: 10px; overflow: hidden; border-radius: 2px; }
  .recap .seg { min-width: 2px; }
  /* Tests lean toward the text color so they differ from Models in lightness too; waiting is striped. */
  .recap .s-models { background: var(--vscode-charts-blue); }
  .recap .s-tests { background: color-mix(in srgb, var(--vscode-charts-yellow) 70%, var(--vscode-foreground)); }
  .recap .s-you { background: repeating-linear-gradient(45deg, var(--vscode-descriptionForeground) 0 3px, transparent 3px 6px); }
  .recap .s-other { background: color-mix(in srgb, var(--vscode-foreground) 25%, var(--vscode-editor-background)); }
  .recap ul, .recap ol { list-style: none; margin: 0; padding: 0; }
  .recap li { margin: 0; }
  .recap .legend { display: flex; flex-wrap: wrap; gap: 2px 16px; margin-top: 6px; font-size: 12px; }
  .recap .swatch { display: inline-block; width: 8px; height: 8px; margin-right: 5px; }
  .recap .stage { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 4fr) minmax(36px, auto); gap: 8px; align-items: center; margin: 3px 0; overflow-wrap: anywhere; }
  .recap .stage .bar { height: 8px; }
  .recap table { width: 100%; border-collapse: collapse; }
  .recap th, .recap td { padding: 2px 0 2px 8px; text-align: left; vertical-align: baseline; }
  .recap th { font-size: 11px; font-weight: normal; }
  .recap th:first-child { font-size: 12px; font-weight: 600; }
  .recap th:first-child, .recap td:first-child { padding-left: 0; }
  .recap .num { text-align: right; white-space: nowrap; }
  .recap .timeline li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  /* Last, so these win. VS Code adds the body class for its own reduce-motion setting. */
  @media (prefers-reduced-motion: reduce) { details::details-content, summary::before, #tasks summary::after { transition: none; } #sidebar .state::before { animation: none !important; } }
  .vscode-reduce-motion details::details-content, .vscode-reduce-motion summary::before, .vscode-reduce-motion #tasks summary::after { transition: none; }
  .vscode-reduce-motion #sidebar .state::before { animation: none !important; }
</style></head><body class="${showRaw ? "showraw" : ""}">
<aside id="sidebar"${sidebarWidth ? ` style="flex-basis:${sidebarWidth}px"` : ""}>
<nav aria-label="Studio"><button aria-current="page">Home</button><button disabled title="Not built yet">Memory</button><button disabled title="Not built yet">Tools</button></nav>
<details id="tasks" open><summary><h2>Tasks</h2></summary><ul id="task-list"><li class="empty">No tasks yet</li></ul></details>
<section id="agents" aria-labelledby="agents-title"><header><h2 id="agents-title">Agents</h2><button id="roles" aria-label="Roles" title="Roles">${SETTINGS_ICON}</button></header><ul id="agent-list"></ul></section>
</aside>
<div id="resizer" role="separator" aria-orientation="vertical" aria-label="Sidebar width" aria-controls="sidebar" aria-valuemin="180" tabindex="0"></div>
<main id="main"><div id="scroll">
<div id="status" hidden><span id="status-icon" aria-hidden="true"></span><span id="status-text" role="status"></span><span id="status-time"></span></div>
<div id="log"></div>
</div>
<div id="composer"><div id="mcpmenu" role="group" aria-label="MCP servers for the next run" hidden></div><div id="box"><ul id="attachments" aria-label="Attached files"></ul><textarea id="prompt" rows="1" placeholder="Send any prompt..." aria-label="Request"></textarea>
<div id="toolbar"><div class="grp"><button id="attach" class="tool" aria-label="Attach files" title="Attach files"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.25 2h1.5v5.25H14v1.5H8.75V14h-1.5V8.75H2v-1.5h5.25z"/></svg></button><button id="mcpbtn" class="tool" aria-expanded="false" aria-controls="mcpmenu" title="MCP servers for the next run">MCP</button></div>
<div class="grp"><button id="rawbtn" class="tool" aria-pressed="${showRaw}">${showRaw ? "Raw on" : "Raw off"}</button><button id="action" class="tool" data-mode="start" aria-label="Start run" title="Start run" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l5 5-1 1-3.3-3.3V14H7.3V4.7L4 8 3 7z"/></svg></button></div></div></div></div></main>
<dialog id="viewer" aria-label="Image preview"><img id="viewer-img" alt="Attached image"><button class="secondary">Close</button></dialog>
<script>
const vscode = acquireVsCodeApi();
const log = document.getElementById('log');
const $ = (id) => document.getElementById(id);
$('rawbtn').onclick = () => {
  const on = document.body.classList.toggle('showraw');
  $('rawbtn').setAttribute('aria-pressed', String(on));
  $('rawbtn').textContent = on ? 'Raw on' : 'Raw off';
};
$('roles').onclick = () => vscode.postMessage({ type: 'roles' });
const sidebar = $('sidebar'), resizer = $('resizer');
function reportWidth() {
  resizer.setAttribute('aria-valuemax', String(Math.round(window.innerWidth * 0.6)));
  resizer.setAttribute('aria-valuenow', String(sidebar.offsetWidth));
}
// Same limits as the CSS, so the saved width is the one on screen.
function setWidth(w) {
  sidebar.style.flexBasis = Math.round(Math.max(180, Math.min(w, window.innerWidth * 0.6))) + 'px';
  reportWidth();
}
const saveWidth = () => vscode.postMessage({ type: 'sidebarWidth', width: sidebar.offsetWidth });
resizer.onfocus = reportWidth;
resizer.onpointerdown = (e) => { if (e.button) return; e.preventDefault(); resizer.setPointerCapture(e.pointerId); };
resizer.onpointermove = (e) => { if (resizer.hasPointerCapture(e.pointerId)) setWidth(e.clientX - 2); }; // the pointer holds the middle of the handle
resizer.onlostpointercapture = saveWidth;
resizer.onkeydown = (e) => {
  const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
  if (!step) return;
  e.preventDefault(); setWidth(sidebar.offsetWidth + step); saveWidth();
};
const CLIS = { claude: ['Claude', ${JSON.stringify(CLAUDE_ICON)}], agy: ['Antigravity', ${JSON.stringify(ANTIGRAVITY_ICON)}] };
let mcp = { selected: [], servers: null }, mcpRows = [];
function renderMcp() {
  const n = mcp.selected.length;
  $('mcpbtn').textContent = n ? 'MCP ' + n : 'MCP';
  const found = mcp.servers || [];
  // A selected server that is no longer found stays listed, so it can be unticked.
  mcpRows = found.concat(mcp.selected.filter((s) => !found.some((f) => f.name === s)).map((name) => ({ name, clis: [] })));
  const rows = mcpRows.map((s, i) => {
    const only = s.clis.map((c) => CLIS[c][0]).join(' and ') + (s.clis.length === 1 ? ' only' : '');
    const marks = s.clis.length ? '<span class="clis" role="img" aria-label="' + only + '" title="' + only + '">' + s.clis.map((c) => CLIS[c][1]).join('') + '</span>' : mcp.servers ? '<span class="dim">not found</span>' : '';
    return '<label><input type="checkbox" data-i="' + i + '"' + (mcp.selected.includes(s.name) ? ' checked' : '') + '><span class="name">' + esc(s.name) + '</span>' + marks + '</label>';
  }).join('');
  const note = !mcp.servers ? 'Checking servers…' : mcpRows.length ? 'Ticked servers are open to every role that has tools.' : 'No connected MCP servers found.';
  $('mcpmenu').innerHTML = rows + '<p>' + note + '</p>';
}
function openMcp(open) {
  $('mcpmenu').hidden = !open;
  $('mcpbtn').setAttribute('aria-expanded', String(open));
}
$('mcpbtn').onclick = () => {
  const open = $('mcpmenu').hidden;
  openMcp(open);
  if (open) { renderMcp(); vscode.postMessage({ type: 'mcp' }); }
};
// Ticking leaves the list in place, so keyboard focus stays on the checkbox.
$('mcpmenu').onchange = (e) => {
  const name = mcpRows[Number(e.target.dataset.i)].name;
  mcp.selected = mcp.selected.filter((s) => s !== name).concat(e.target.checked ? [name] : []);
  $('mcpbtn').textContent = mcp.selected.length ? 'MCP ' + mcp.selected.length : 'MCP';
  vscode.postMessage({ type: 'mcpSelect', selected: mcp.selected });
};
$('composer').onkeydown = (e) => { if (e.key === 'Escape' && !$('mcpmenu').hidden) { openMcp(false); $('mcpbtn').focus(); } };
document.onclick = (e) => { if (!$('mcpmenu').hidden && !e.target.closest('#mcpmenu, #mcpbtn')) openMcp(false); };
// A bar needs both numbers. With tokens but no window size, only the count is shown.
function contextBar(a) {
  const used = Number(a.tokens) || 0, size = Number(a.window) || 0;
  const pct = used && size ? Math.min(100, used / size * 100) : 0;
  const text = !used ? '– ctx' : !size ? Math.round(used / 1000) + 'k ctx' : (pct < 1 ? '<1' : Math.round(pct)) + '% ctx';
  const detail = !used ? 'No context use yet' : used.toLocaleString('en-US') + (size ? ' of ' + size.toLocaleString('en-US') : '') + ' tokens';
  return '<span class="ctx" title="' + detail + '"><span class="meter" role="meter" aria-label="Context used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(pct) + '" aria-valuetext="' + detail + '"><span style="width:' + pct.toFixed(1) + '%' + (pct ? ';min-width:2px' : '') + '"></span></span><span class="pct">' + esc(text) + '</span></span>';
}
// Task statuses are free text; this picks which of the status colors each one gets.
const tone = (s) => s === 'running' ? 'Working' : s === 'merged' || s === 'accepted' ? 'Done' : /^(rejected|exhausted|skipped|failed)$/.test(s) ? 'Failed' : /^waiting|paused$/.test(s) ? 'Limit reached' : 'Idle';
// The status word with its circle; "tone" picks the circle's color, fill and pulse.
const stateMark = (tone, label) => '<span class="state"' + (tone === 'Working' ? ' style="--phase:-' + (Date.now() % 1600) + 'ms"' : '') + ' data-state="' + esc(tone) + '">' + esc(label) + '</span>';
function renderTasks(tasks) {
  $('task-list').innerHTML = tasks.map((t) => {
    const goal = String(t.goal ?? ''), status = String(t.status ?? '');
    return '<li title="' + esc(goal) + '"><span class="task-goal name">' + esc(goal.split('\\n')[0]) + '</span><span class="info"><span class="name">' + esc(t.id) + ' · ' + esc(t.kind) + '</span>' + stateMark(tone(status), status.charAt(0).toUpperCase() + status.slice(1)) + '</span></li>';
  }).join('') || '<li class="empty">No tasks yet</li>';
}
function renderAgents(agents) {
  $('agent-list').innerHTML = agents.map((a) => {
    const model = a.model + (a.effort ? ' ' + a.effort[0].toUpperCase() + a.effort.slice(1) : '');
    return '<li><span class="agent-name name">' + esc(a.name) + '</span><span class="agent-info"><span class="name" title="' + esc(model) + '">' + esc(model) + '</span>' + stateMark(a.status, a.status) + '</span>' + contextBar(a) + '</li>';
  }).join('');
}
let attachments = [];
let running = false, cancelSent = false;
const UP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l5 5-1 1-3.3-3.3V14H7.3V4.7L4 8 3 7z"/></svg>';
const STOP = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>';
// One button: Start run when idle, Cancel run while a run is active.
function syncAction() {
  const a = $('action'), p = $('prompt');
  const label = running ? 'Cancel run' : 'Start run';
  const mode = running ? 'cancel' : 'start';
  // Replacing the icon between mouse down and up would swallow the click, and this runs after every run event.
  if (a.dataset.mode !== mode) { a.dataset.mode = mode; a.innerHTML = running ? STOP : UP; }
  a.setAttribute('aria-label', label); a.setAttribute('title', label);
  a.disabled = running ? cancelSent : !(p.value || '').trim();
  p.placeholder = running ? 'Run in progress. You can draft the next prompt.' : 'Send any prompt...';
}
function grow() { // tolerate a missing or zero scrollHeight
  const p = $('prompt'); if (!p.style) return;
  p.style.height = 'auto';
  if (p.scrollHeight) p.style.height = p.scrollHeight + 'px';
}
$('prompt').addEventListener('input', () => { grow(); syncAction(); });
const FILE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1h6.5L13 4.5V15H3V1zm1.2 1.2v11.6h7.6V5.5H8.5V2.2H4.2z"/></svg>';
const REMOVE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 3.5L8 7.1l3.6-3.6.9.9L8.9 8l3.6 3.6-.9.9L8 8.9l-3.6 3.6-.9-.9L7.1 8 3.5 4.4z"/></svg>';
function renderAttachments() {
  const list = document.getElementById('attachments');
  list.innerHTML = attachments.map((a, i) => '<li title="' + esc(a.path) + '"><button class="thumb" data-view="' + i + '"' + (a.preview ? ' aria-label="Preview ' + esc(a.name) + '" title="Preview ' + esc(a.name) + '"><img src="' + esc(a.preview) + '" alt="">' : ' disabled aria-hidden="true">' + FILE) + '</button><span class="name">' + esc(a.name) + '</span><span class="dims"></span><button class="remove" data-remove="' + i + '" aria-label="Remove ' + esc(a.name) + '" title="Remove ' + esc(a.name) + '">' + REMOVE + '</button></li>').join('');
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
  syncAction();
});
$('action').onclick = () => {
  if (running) { if (cancelSent) return; cancelSent = true; vscode.postMessage({ type: 'cancel' }); return syncAction(); }
  const p = $('prompt');
  if (p.value.trim()) { vscode.postMessage({ type: 'start', prompt: p.value, attachments: attachments.map((a) => a.path) }); attachments = []; renderAttachments(); }
  p.value = ''; grow(); syncAction();
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Follow new content only for a reader who is already at the bottom.
const scroller = $('scroll');
const atBottom = () => scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 30;
const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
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
  running = s.state === 'working' || s.state === 'waiting';
  cancelSent = running && (cancelSent || !!s.cancelling);
  syncAction(); // never touches the draft or the attachments
  tick();
}
syncAction();
window.addEventListener('message', (m) => {
  if (m.data.type === 'status') return showStatus(m.data.status);
  if (m.data.type === 'agents') return renderAgents(m.data.agents);
  if (m.data.type === 'tasks') return renderTasks(m.data.tasks);
  if (m.data.type === 'mcp') {
    const next = { selected: m.data.selected, servers: m.data.servers || mcp.servers };
    // Redraw only on a real change: replacing the list drops focus and can swallow a click.
    if (JSON.stringify(next) !== JSON.stringify(mcp)) { mcp = next; renderMcp(); }
    return;
  }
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
