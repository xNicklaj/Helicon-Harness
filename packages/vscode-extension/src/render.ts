import type { HarnessEvent, RunRecap } from "@helicon/core";

/**
 * Event → HTML for the Studio feed. Event data carries model text and command
 * output, so every value goes through `esc` (directly or via `inline`/`markdown`).
 */

type Data = Record<string, any>;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** Inline code and bold. Escapes first, so the only tags in the output are the ones added here. */
export function inline(s: unknown): string {
  return esc(s)
    .replace(/`([^`\n]+)`/g, (_, code: string) => `<code>${code.replace(/\*/g, "&#42;")}</code>`)
    .replace(/(?<![\w/*])\*\*(?![\s/*])(.+?)(?<![\s/*])\*\*(?![\w/*])/g, "<strong>$1</strong>"); // the guards leave globs like src/**/*.ts alone
}

const ITEM = /^\s*(?:[-*+•]|(\d{1,9})[.)])\s+(.*)$/;

/**
 * The Markdown subset the feed shows: paragraphs, lists, bold, inline code and
 * fenced code blocks. No links, images or raw HTML.
 * shortcut: nested lists are flattened and headings stay literal; parse them if models start relying on either.
 */
export function markdown(src: unknown): string {
  let out = "";
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; start: number; items: string[] } | undefined;
  let code: string[] | undefined;
  const flush = () => {
    if (para.length) out += `<p>${para.map(inline).join("<br>")}</p>`;
    if (list) out += `<${list.tag}${list.start === 1 ? "" : ` start="${list.start}"`}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`;
    para = [];
    list = undefined;
  };
  const closeCode = () => {
    out += `<pre><code>${esc(code!.join("\n"))}</code></pre>`;
    code = undefined;
  };
  for (const line of String(src ?? "").split(/\r\n?|\n/)) {
    const fence = /^\s*```/.test(line);
    if (code) {
      if (fence) closeCode();
      else code.push(line);
      continue;
    }
    const item = ITEM.exec(line);
    if (fence) {
      flush();
      code = [];
    } else if (item) {
      const tag = item[1] === undefined ? "ul" : "ol";
      if (para.length || (list && list.tag !== tag)) flush();
      list ??= { tag, start: Number(item[1] ?? 1), items: [] };
      list.items.push(item[2]!);
    } else if (!line.trim()) {
      if (para.length) flush(); // a list stays open, so blank lines between items don't split it
    } else if (list && /^\s/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
    } else {
      if (list) flush();
      para.push(line);
    }
  }
  if (code) closeCode(); // unclosed fence
  flush();
  return out;
}

/** First sentence of the first paragraph, for the collapsed view of a task. */
export function firstSentence(s: unknown): string {
  const para = String(s ?? "").trim().split(/\n\s*\n|\n(?=\s*(?:[-*+•]\s|\d+[.)]\s|```))/)[0]!;
  const line = para.replace(/\s+/g, " ").replace(/^(?:[-*+•]|\d+[.)]|#+) /, "");
  const one = /^.*?[.!?](?<!\b(?:e\.g|i\.e|vs)\.)(?=\s|$)/.exec(line)?.[0] ?? line;
  return one.length > 200 ? `${one.slice(0, 199)}…` : one;
}

const label = (text: string) => `<div class="label">${text}</div>`;
const list = (items: string[]) => (items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>` : "");

function tasks(specs: Data[]): string {
  return specs
    .map((t) => {
      const after = (t.depends_on ?? []).join(", ");
      return (
        `<div class="task"><div><b>${esc(t.id)}</b> <span class="chip">${esc(t.kind)}</span> <span class="dim">${after ? `after ${esc(after)}` : "no dependencies"}</span></div>` +
        `<p>${inline(firstSentence(t.goal))}</p>` +
        `<details><summary>Full goal and acceptance criteria</summary>${markdown(t.goal)}${label("Acceptance criteria")}${list((t.acceptance_criteria ?? []).map(inline))}</details></div>`
      );
    })
    .join("");
}

function findings(all: Data[]): string {
  if (!all.length) return "";
  return `<ul class="findings">${all
    .map((f) => {
      const where = [f.file ? `<code>${esc(f.file)}</code>` : "", f.tasks?.length ? `<span class="dim">${esc(f.tasks.join(", "))}</span>` : ""].join(" ");
      return `<li><span class="sev ${f.severity === "blocker" ? "bad" : "warn"}">${esc(f.severity)}</span> ${where}${markdown(f.rationale)}</li>`;
    })
    .join("")}</ul>`;
}

/** Verdict first, then summary, then findings. */
function review(ok: boolean, verdict: string, d: Data): string {
  return `<div class="verdict ${ok ? "good" : "bad"}">${ok ? "✓" : "✗"} ${verdict}</div>${markdown(d.summary)}${findings(d.findings ?? [])}`;
}

const verdictReview = (d: Data) => review(d.verdict === "accept", d.verdict === "accept" ? "Accepted" : "Rejected", d);

function body(e: HarnessEvent): string | undefined {
  const d = e.data as Data;
  const text = (s: unknown) => markdown(s) || undefined;
  switch (e.type) {
    case "run.started":
      return `<p>Run started:</p>${markdown(d.prompt)}`;
    case "route.decided":
      return `<p><b>${esc(d.complexity)}</b> request, planning on the <b>${esc(d.planning_tier)}</b> tier.</p>${markdown(d.rationale)}`;
    case "scan.completed":
      return (
        `<p>Engine: <b>${esc(d.engine)}</b>${d.cached ? ' <span class="dim">(cached)</span>' : ""}</p>${markdown(d.summary)}` +
        (d.versions && Object.keys(d.versions).length ? label("Versions") + list(Object.entries(d.versions).map(([k, v]) => `${esc(k)}: ${esc(v)}`)) : "") +
        (d.relevant_paths?.length ? label("Relevant paths") + list(d.relevant_paths.map((p: string) => `<code>${esc(p)}</code>`)) : "")
      );
    case "plan.proposed": {
      const specs: Data[] = d.tasks ?? (d.respec ? [d.respec] : (d.followups ?? []));
      const title = d.tasks ? `${specs.length} task(s)` : d.respec ? `Rewritten task for ${esc(e.task)}` : `${specs.length} follow-up task(s)`;
      return `<p>${title}</p>${tasks(specs)}`;
    }
    case "plan.reviewed": {
      const blockers = (d.findings ?? []).filter((f: Data) => f.severity === "blocker").length;
      return review(!blockers, blockers ? `${blockers} blocker(s)` : "No blockers", d);
    }
    case "review.verdict":
    case "final_review.completed":
      return verdictReview(d);
    case "task.finished":
      return text(`${e.task}: ${d.status}${d.reason ? ` (${d.reason})` : ""}`);
    case "attempt.started":
      return text(`${e.task} attempt ${e.attempt} on ${d.family}/${d.tier} (${d.effort})`);
    case "preset.ran":
      return text(`${d.preset}: exit ${d.exit_code}`);
    case "escalation":
      return text(`${e.task}: ${d.from.tier} → ${d.to.family}/${d.to.tier} (${d.reason})`);
    case "studio.message":
      return text(d.text || d.message);
    case "run.promoted":
      return text(`Promoted ${d.target} → ${String(d.sha).slice(0, 10)}`);
    case "run.finished":
      return text(`Run finished: ${d.status}`);
    case "warning":
    case "error":
      return text(d.message);
    case "cli.exited":
      return d.status === "ok" ? undefined : text(`${d.cli} ${d.role}: ${d.status} ${d.error || ""}`);
    default:
      return undefined;
  }
}

function approval(d: Data): string {
  const button = (attrs: string, text: string, secondary = true) => `<button${secondary ? ' class="secondary"' : ""} ${attrs}>${text}</button>`;
  let h = label("Your decision");
  if (d.kind === "plan") {
    h += `<h3>Plan</h3>${tasks(d.tasks)}`;
    if (d.unresolved?.length) h += `<div class="label bad">Unresolved review blockers</div>${findings(d.unresolved)}`;
  } else if (d.kind === "result") {
    h += `<h3>Result</h3>${label("Tasks")}${list(d.tasks.map((t: Data) => `<b>${esc(t.id)}</b>: ${esc(t.outcome)}`))}`;
    h += label("Changed files") + list(d.files.map((f: string) => `<code>${esc(f)}</code>`));
    if (d.final_review) h += label("Final review") + verdictReview(d.final_review);
    else if (d.final_review_error) h += `<p class="bad">Final review did not run: ${esc(d.final_review_error)}</p>`;
    h += `<p class="dim">tokens ${esc(d.tokens.total)}, wasted ${esc(d.tokens.wasted)}</p>${button("data-diff", "Open diff")}`;
  } else if (d.kind === "questions") {
    h += d.questions.map((q: Data) => `<label class="question">${inline(q.question)}<input data-q="${esc(q.id)}" placeholder="${esc((q.options || []).join(" / "))}"></label>`).join("");
  } else h += markdown(d.message);
  h += '<textarea placeholder="feedback (optional)" aria-label="Feedback (optional)"></textarea>';
  // The deny button is the result's reject: it carries the feedback.
  const choices: string[] = d.kind === "questions" ? ["answer"] : d.kind === "plan" ? ["approve"] : (d.choices || ["ok"]).filter((c: string) => d.kind !== "result" || c !== "reject");
  h += choices.map((c, i) => button(`data-choice="${esc(c)}"`, esc(c), i > 0)).join("");
  if (d.kind === "plan" || d.kind === "result") h += button("data-deny", d.kind === "plan" ? "reject / revise" : "reject");
  return h;
}

const LABELS: Record<string, [string, string]> = {
  "route.decided": ["Council", "routing"], "scan.completed": ["Council", "project scan"], "plan.proposed": ["Council", "planning"],
  "plan.reviewed": ["Council", "plan review"], "review.verdict": ["Review", "task review"],
  escalation: ["Calling on an elder", "escalation to a stronger model"], "final_review.completed": ["Chorus", "final review vs your request"],
  "run.rolled_back": ["Tragedy", "run rolled back"], "quota.paused": ["Resting", "quota paused"],
};

function who(e: HarnessEvent): unknown {
  const d = e.data as Data;
  if (d.persona) return d.persona;
  if (e.actor === "user") return "You (the Oracle)";
  if (e.actor === "harness") return "Hermes";
  return e.actor.replace("agent:", "");
}

function message(e: HarnessEvent): string | undefined {
  const d = e.data as Data;
  if (e.type === "approval.requested") return approval(d);
  if (e.type === "editor.action_required") return `${label("Editor action needed")}${markdown(d.message)}<button data-done>Done</button>`;
  const b = body(e);
  if (b === undefined) return undefined;
  const lab = LABELS[e.type];
  const meta = [d.model || d.reviewer?.model, d.effort, e.task].filter(Boolean).join(" · ");
  return (
    (lab ? `<div class="label">${lab[0]} <small>· ${lab[1]}</small></div>` : "") +
    `<span class="who">${esc(who(e))}</span><span class="meta">${esc(meta)}</span>${b}${raw(e)}`
  );
}

const raw = (e: HarnessEvent) => `<div class="raw">${esc(JSON.stringify(e, null, 2))}</div>`;

/** The inner HTML of the feed entry for an event, or undefined when the feed doesn't show it. */
export function render(e: HarnessEvent): string | undefined {
  try {
    return message(e);
  } catch {
    // An unexpected event shape must not stop the rest of the feed.
    return `<p class="bad">Could not display ${esc(e.type)}.</p>${raw(e)}`;
  }
}

const SEGMENTS = [["models", "Models"], ["tests", "Tests"], ["you", "You"], ["other", "Other"]] as const;
const unknown = '<span class="dim">unknown</span>';

/** 45s, 3m 12s, 1h 02m. Undefined is "unknown". */
export function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "unknown";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

const time = (ms: number | undefined) => (ms === undefined ? unknown : duration(ms));
const text = (s: string | undefined) => (s === undefined || s === "" ? unknown : esc(s));
const pct = (part: number, whole: number) => (whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0);

/** The run recap card. Every string from the recap goes through `esc`; numbers are formatted here. */
export function renderRecap(r: RunRecap): string {
  const head =
    `<div class="verdict good">✓ Accepted</div><div class="label">Run recap</div>` +
    `<p>${r.tasks} task(s) · ${r.modelRuns} model run(s) · ${r.tokens} tokens · total ${time(r.totalMs)} · without your waits ${time(r.activeMs)}</p>`;

  // The split is all or nothing: a bar with an unknown part would claim more than we know.
  const split = r.split;
  const whole = split ? split.models + split.tests + split.you + split.other : 0;
  const bar = split
    ? `<div class="bar" aria-hidden="true">${SEGMENTS.map(([k]) => `<span class="seg s-${k}" style="width:${pct(split[k], whole).toFixed(2)}%"></span>`).join("")}</div>`
    : "";
  const legend = `<ul class="legend">${SEGMENTS.map(([k, name]) => `<li><span class="swatch s-${k}" aria-hidden="true"></span>${name} ${split ? `${duration(split[k])} (${Math.round(pct(split[k], whole))}%)` : unknown}</li>`).join("")}</ul>`;

  const longest = Math.max(0, ...r.stages.map((s) => s.ms ?? 0));
  const stages = `<ul class="stages">${r.stages
    .map((s) => {
      const width = s.ms === undefined ? 0 : pct(s.ms, longest);
      const mark = s.rejected ? ` <span class="warn">${s.rejected} rejected</span>` : "";
      return `<li class="stage"><span>${esc(s.label)}${mark}</span><span class="bar" aria-hidden="true"><span class="seg s-stage" style="width:${width.toFixed(2)}%"></span></span><span>${time(s.ms)}</span></li>`;
    })
    .join("")}</ul>`;

  const models = [...r.models].sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1));
  const table =
    `<div class="scroll" tabindex="0" role="region" aria-label="Models"><table><thead><tr><th>Persona</th><th>Model</th><th>Did</th><th class="num">Runs</th><th class="num">Time</th><th class="num">Tokens</th></tr></thead><tbody>` +
    models.map((m) => `<tr><td>${text(m.persona)}</td><td>${text(m.model)}</td><td>${text(m.role)}</td><td class="num">${m.runs}</td><td class="num">${time(m.ms)}</td><td class="num">${m.tokens}</td></tr>`).join("") +
    `</tbody></table></div>`;

  const costs: string[] = [];
  if (r.costs.tests) costs.push(`${r.costs.tests.runs} test run(s), ${time(r.costs.tests.ms)} in total`);
  for (const c of r.costs.rejected) costs.push(`${esc(c.task)}: ${c.attempts} rejected attempt(s), ${time(c.ms)}`);
  const cost = costs.length ? `${label("What cost the most")}${list(costs)}` : "";

  const timeline = `<details><summary>Full timeline</summary><ol class="timeline">${r.timeline
    .map((s) => `<li><span class="who">${text(s.who)}</span> ${esc(s.label)}${s.ms === undefined ? "" : ` <span class="dim">${duration(s.ms)}</span>`}</li>`)
    .join("")}</ol></details>`;

  return `<div class="recap">${head}${bar}${legend}${label("Stages")}${stages}${label("Models")}${table}${cost}${timeline}</div>`;
}

/**
 * `render`, plus the recap card when the run was promoted. `recapOf` builds it from
 * the history log (not the feed's capped event list); it runs only for that one event.
 */
export function renderEvent(e: HarnessEvent, recapOf: (run: string) => RunRecap): string | undefined {
  const h = render(e);
  if (h === undefined || e.type !== "run.finished" || !e.run || (e.data as Data).status !== "promoted") return h;
  try {
    return h + renderRecap(recapOf(e.run));
  } catch {
    return h; // the card is a bonus; an unreadable log must not hide the run's end
  }
}
