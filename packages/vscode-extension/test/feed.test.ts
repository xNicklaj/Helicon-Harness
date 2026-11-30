import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import type { HarnessEvent, RunRecap } from "@helicon/core";
import { html } from "../src/feedHtml.js";
import { LiveAgents, MAX_STEPS, MAX_TEXT } from "../src/live.js";
import { duration, firstSentence, markdown, render, renderEvent, renderRecap } from "../src/render.js";

const event = (type: string, data: object, actor = "harness") => ({ type, ts: "", actor, task: "t1", attempt: 1, data }) as HarnessEvent;
const out = (type: string, data: object) => render(event(type, data))!;
const approval = (data: object) => out("approval.requested", { approvalId: "a1", ...data });

const result = (extra: object) =>
  approval({
    kind: "result", tasks: [{ id: "t1", outcome: "accepted" }], files: ["a.ts"], tokens: { total: 10, wasted: 1 },
    base: "b", integration: "i", choices: ["approve", "reject"], ...extra,
  });

const task = (extra: object = {}) => ({ id: "t1", kind: "code", depends_on: [], goal: "Add the thing. Then more detail.\n\n- step", acceptance_criteria: ["tests pass"], ...extra });

describe("markdown", () => {
  it("renders paragraphs, lists, bold, inline code and code blocks", () => {
    expect(markdown("One **two** `three`\nfour\n\nfive")).toBe("<p>One <strong>two</strong> <code>three</code><br>four</p><p>five</p>");
    expect(markdown("Intro:\n- a\n  wrapped\n\n- b\nafter")).toBe("<p>Intro:</p><ul><li>a wrapped</li><li>b</li></ul><p>after</p>");
    expect(markdown("3. c\n4) d")).toBe('<ol start="3"><li>c</li><li>d</li></ol>');
    expect(markdown("```ts\n**x** < 1\n\n- y\n```\nz")).toBe("<pre><code>**x** &lt; 1\n\n- y</code></pre><p>z</p>");
    expect(markdown("```\nunclosed")).toBe("<pre><code>unclosed</code></pre>");
    expect(markdown(undefined)).toBe("");
  });

  it("leaves asterisks in code and globs alone", () => {
    expect(markdown("`a ** b ** c` and src/**/*.ts, lib/**/*.js")).toBe("<p><code>a &#42;&#42; b &#42;&#42; c</code> and src/**/*.ts, lib/**/*.js</p>");
  });

  it("shows HTML and links as text", () => {
    const o = markdown('<script>alert(1)</script> [x](javascript:alert(1)) <a href="https://e.test">y</a> https://e.test\n`<img src=x onerror=a()>`');
    expect(o).not.toMatch(/<(script|a|img)\b/);
    expect(o).toContain("&lt;script&gt;");
    expect(o).toContain("[x](javascript:alert(1))");
    expect(o).toContain("<code>&lt;img src=x onerror=a()&gt;</code>");
  });
});

describe("firstSentence", () => {
  it("takes the first sentence, skipping e.g. and file names", () => {
    expect(firstSentence("Fix base.ts for agy, e.g. the id case. Then test.")).toBe("Fix base.ts for agy, e.g. the id case.");
    expect(firstSentence("No full stop\n- a. b")).toBe("No full stop");
    expect(firstSentence("x".repeat(300))).toHaveLength(200);
  });
});

describe("feed messages", () => {
  it("shows one block per planned task with the detail collapsed", () => {
    for (const o of [out("plan.proposed", { tasks: [task(), task({ id: "t2", depends_on: ["t1"] })] }), approval({ kind: "plan", tasks: [task(), task({ id: "t2", depends_on: ["t1"] })] })]) {
      expect(o.match(/class="task"/g)).toHaveLength(2);
      expect(o).toContain("no dependencies");
      expect(o).toContain("after t1");
      expect(o).toContain("<p>Add the thing.</p><details><summary>");
      expect(o).toContain("<li>tests pass</li>");
      expect(o).not.toContain("<details open");
    }
    expect(out("plan.proposed", { respec: task({ id: "t1-respec" }) })).toContain("t1-respec");
    expect(out("plan.proposed", { followups: [task({ id: "fix" })] })).toContain("1 follow-up task(s)");
  });

  it("puts a review's verdict before its summary and findings", () => {
    const findings = [{ severity: "blocker", file: "a.ts", rationale: "broken" }];
    for (const type of ["review.verdict", "final_review.completed", "plan.reviewed"]) {
      const o = out(type, { verdict: "reject", summary: "Summary here", findings });
      expect(o).toMatch(/class="verdict bad".*Summary here.*class="findings".*blocker.*<code>a\.ts<\/code>.*broken/s);
    }
    expect(out("plan.reviewed", { summary: "ok", findings: [] })).toContain("No blockers");
  });

  it("hides events the feed does not show, and survives malformed ones", () => {
    expect(render(event("lock.acquired", {}))).toBeUndefined();
    expect(render(event("cli.exited", { status: "ok" }))).toBeUndefined();
    expect(out("escalation", {})).toContain("Could not display escalation");
  });

  it("only ever emits its own tags and attributes, whatever the event data says", () => {
    const x = `"'><img src=x onerror=alert(1)></code></pre><a href="javascript:alert(1)">**\`<script>\`**`;
    const hostile = task({ id: x, kind: x, depends_on: [x], goal: `${x}\n\`\`\`\n${x}`, acceptance_criteria: [x] });
    const review = { verdict: x, summary: x, findings: [{ severity: x, file: x, tasks: [x], rationale: x }] };
    const base = { persona: x, model: x, effort: x, status: x, reason: x, message: x, error: x };
    const messages = [
      ...["run.started", "task.finished", "attempt.started", "preset.ran", "studio.message", "run.promoted", "run.finished", "warning", "error", "cli.exited", "editor.action_required"].map((t) => out(t, { ...base, prompt: x, text: x, preset: x, cli: x, role: x })),
      out("route.decided", { ...base, complexity: x, planning_tier: x, rationale: x }),
      out("scan.completed", { ...base, engine: x, summary: x, versions: { [x]: x }, relevant_paths: [x] }),
      out("escalation", { from: { tier: x }, to: { family: x, tier: x }, reason: x }),
      out("plan.proposed", { tasks: [hostile] }),
      ...["plan.reviewed", "review.verdict", "final_review.completed"].map((t) => out(t, review)),
      approval({ kind: "plan", tasks: [hostile], unresolved: review.findings }),
      result({ tasks: [{ id: x, outcome: x }], files: [x], tokens: { total: x, wasted: x }, final_review: review, choices: [x] }),
      result({ final_review_error: x }),
      approval({ kind: "questions", questions: [{ id: x, question: x, options: [x] }] }),
      approval({ kind: x, message: x, choices: [x] }),
    ];
    const tags = /^<\/?(div|span|p|br|b|strong|small|code|pre|ul|ol|li|h3|details|summary|label|input|textarea|button)( (class|start|data-q|data-choice|data-diff|data-deny|data-done|placeholder|aria-label)(="[^"<>]*")?)*>$/;
    for (const m of messages) for (const tag of m.match(/<[^>]*>?/g)!) expect(tag).toMatch(tags);
  });
});

describe("feed result approval", () => {
  it("shows the escaped reason when the final review did not run, with choices intact", () => {
    const o = result({ final_review_error: "boom <>&" });
    expect(o).toContain('<p class="bad">Final review did not run: boom &lt;&gt;&amp;</p>');
    expect(o).toContain('data-choice="approve"');
    expect(o).toContain("data-deny>reject</button>");
    expect(o).not.toContain('data-choice="reject"');
  });

  it("renders the review and no notice when the final review ran", () => {
    const o = result({ final_review: { verdict: "accept", summary: "fine", findings: [{ severity: "suggestion", rationale: "missing test" }] }, final_review_error: "ignored" });
    expect(o).toContain("missing test");
    expect(o).not.toContain("Final review did not run");
  });

  it("shows neither notice nor review when both are absent", () => {
    const o = result({});
    expect(o).not.toContain("Final review");
    expect(o).toContain("tokens 10, wasted 1");
  });
});

describe("user edits", () => {
  it("offers keep, shelve and abort as three buttons", () => {
    const o = approval({ kind: "user_edit", message: "You changed a.ts", choices: ["keep", "shelve", "abort"] });
    expect([...o.matchAll(/data-choice="([^"]+)"/g)].map((m) => m[1])).toEqual(["keep", "shelve", "abort"]);
  });

  it("shows the shelf ref, the restore command and the whole-file note", () => {
    const o = out("user.edits_shelved", { ref: "refs/harness/shelves/r1/t1-1", command: "git checkout refs/harness/shelves/r1/t1-1 -- a.ts", files: ["a.ts", "b.ts"], whole_files: ["a.ts"], reason: "shelve" });
    expect(o).toContain("<code>refs/harness/shelves/r1/t1-1</code>");
    expect(o).toContain("<code>git checkout refs/harness/shelves/r1/t1-1 -- a.ts</code>");
    expect(o).toContain("a.ts saved whole, including changes the agent made.");
  });
});

describe("live agent blocks", () => {
  const live = (data: object) => ({ ...event("agent.live", { agent: "a", ...data }), ts: "2026-01-01T00:00:00.000Z" });

  it("collects steps, sends only changes, and escapes everything", () => {
    const x = "<img src=x onerror=a()>";
    const agents = new LiveAgents();
    expect(agents.apply(live({ kind: "start", role: x, persona: x, model: x }))).toBe(true);
    agents.apply(live({ kind: "text", id: "s1", text: "Hel" }));
    agents.apply(live({ kind: "text", id: "s1", text: `lo ${x}` }));
    agents.apply(live({ kind: "thinking", id: "s2", text: x }));
    agents.apply(live({ kind: "tool", id: "t", tool: x, arg: x }));
    const [first] = agents.take();
    expect(first!.steps.map((s) => s.id)).toEqual(["s1", "s2", "t"]);
    expect(first!.steps[0]!.html).toContain("Hello &lt;img");
    expect(agents.take()).toEqual([]);
    agents.apply(live({ kind: "output", id: "t", text: x }));
    const [next] = agents.take();
    expect(next!.steps.map((s) => s.id)).toEqual(["t"]);
    expect(next!.steps[0]!.html).toMatch(/^<details><summary>.*<pre>/);
    expect(JSON.stringify([first, next, agents.snapshot("a")])).not.toContain("<img");
    agents.apply(live({ kind: "end", status: "ok" }));
    expect(agents.take()[0]).toMatchObject({ end: Date.parse("2026-01-01T00:00:00.000Z"), steps: [] });
  });

  it("caps the steps and text kept per agent", () => {
    const agents = new LiveAgents();
    agents.apply(live({ kind: "start" }));
    for (let i = 0; i <= MAX_STEPS; i++) agents.apply(live({ kind: "tool", id: `t${i}`, tool: "Read", arg: "f" }));
    expect(agents.take()[0]!.dropped).toEqual(["t0"]);
    agents.apply(live({ kind: "text", id: "big", text: "z".repeat(MAX_TEXT * 2) }));
    const block = agents.snapshot("a")!;
    expect(block.steps).toHaveLength(MAX_STEPS);
    expect(block.steps.at(-1)!.html).toBe(`<p>…${"z".repeat(MAX_TEXT - 1)}</p>`);
  });
});

describe("run recap card", () => {
  const recap = (extra: Partial<RunRecap> = {}): RunRecap => ({
    runId: "r1", tasks: 2, modelRuns: 5, tokens: 1234, totalMs: 600_000, activeMs: 480_000,
    split: { models: 300_000, tests: 120_000, you: 120_000, other: 60_000 },
    stages: [
      { label: "Planning", ms: 30_000, split: { models: 20_000, tests: 0, you: 10_000, other: 0 } },
      { label: "t1", task: "t1", ms: 250_000, rejected: 2 },
      { label: "t1-fix", task: "t1-fix", ms: 100_000, rejected: 0 },
      { label: "Final review", ms: 45_000 },
    ],
    models: [
      { persona: "Athena", model: "fast-model", roles: ["worker"], runs: 1, ms: 20_000, tokens: 10 },
      { persona: "Apollo", model: "big-model", roles: ["plan_reviewer", "reviewer"], runs: 4, ms: 3_792_000, tokens: 402_300 },
    ],
    costs: { tests: { runs: 3, ms: 120_000 }, rejected: [{ task: "t1", attempts: 2, ms: 65_000 }] },
    timeline: [{ at: 1, label: "worker run · t1", who: "Apollo/worker", ms: 12_000 }, { at: 2, label: "Attempt 1 rejected · t1", who: "harness" }],
    ...extra,
  });
  const finished = (status: string) => ({ ...event("run.finished", { status }), run: "r1" }) as HarnessEvent;
  const at = (o: string, ...parts: string[]) => parts.map((p) => o.indexOf(p));
  const sorted = (xs: number[]) => xs.every((x, i) => x >= 0 && (i === 0 || x > xs[i - 1]!));

  it("formats durations as a clock", () => {
    expect([45_000, 192_000, 3_720_000, undefined].map(duration)).toEqual(["0:45", "3:12", "1:02:00", "unknown"]);
  });

  it("shows header, split legend, stages, models by time, costs and a closed timeline, in order", () => {
    const o = renderRecap(recap());
    expect(sorted(at(o, "Accepted", "Run recap", "2 tasks", "5 model runs", "1k tokens", ">10:00<", "8:00 without your waits", '<div class="bar"',
      "Models 5:00 · 50%", "Tests 2:00 · 20%", "You 2:00 · 20%", "Other 1:00 · 10%", "Planning", ">t1 <", "2 rejected", "t1-fix", "Final review",
      "Apollo", "plan review, review", "402k", "Athena", "build", "What cost the most", "Tests ran 3 times: <b>2:00</b>", "2 rejected attempts on t1: <b>1:05</b>", "<details><summary>Full timeline</summary>"))).toBe(true);
    expect(o).toContain("1:03:12"); // Apollo's 3792s
    expect(o).not.toContain("<details open");
    expect(o).toContain('aria-label="Models 0:20, You 0:10"'); // a stage bar says its parts in words
    expect(o).toContain('aria-label="Breakdown unknown"');
    expect(o).toContain('style="width:100.00%"'); // the longest stage is the full width
  });

  it("names Other only once it reaches 1%", () => {
    expect(renderRecap(recap({ split: { models: 600_000, tests: 0, you: 0, other: 1000 } }))).not.toContain("Other 0:01");
  });

  it("leaves out a cost line that does not apply", () => {
    const o = renderRecap(recap({ costs: { rejected: [] } }));
    expect(o).not.toContain("What cost the most");
    const noRejects = renderRecap(recap({ costs: { tests: { runs: 1, ms: 5000 }, rejected: [] } }));
    expect(noRejects).toContain("Tests ran once: <b>0:05</b>");
    expect(noRejects).not.toContain("ejected attempt");
  });

  it("shows unknown for missing values and draws no split bar", () => {
    const o = renderRecap(recap({ totalMs: undefined, activeMs: undefined, split: undefined, stages: [{ label: "Planning" }], models: [{ roles: [], runs: 1, tokens: 0 }], costs: { tests: { runs: 1 }, rejected: [] } }));
    expect(o).not.toContain('<div class="bar"');
    expect(o).toContain('class="total"><span');
    expect(o.match(/unknown/g)!.length).toBeGreaterThanOrEqual(8);
    expect(o).toContain("Models <span class=\"dim\">unknown</span>");
  });

  it("escapes every string taken from events", () => {
    const x = "<img src=x onerror=a()>";
    const o = renderRecap(recap({
      stages: [{ label: x, task: x, ms: 1000, rejected: 1 }],
      models: [{ persona: x, model: x, roles: [x], runs: 1, ms: 1, tokens: 1 }],
      costs: { tests: { runs: 1, ms: 1 }, rejected: [{ task: x, attempts: 1, ms: 1 }] },
      timeline: [{ label: x, who: x, ms: 1 }],
    }));
    expect(o).not.toContain("<img");
    expect(o).toContain("&lt;img src=x onerror=a()&gt;");
    // and through the feed path
    expect(renderEvent(finished("promoted"), () => recap({ costs: { rejected: [{ task: x, attempts: 1 }] } }))).not.toContain("<img");
  });

  it("adds the card only to a promoted run.finished", () => {
    const build = (run: string) => recap({ runId: run });
    expect(renderEvent(finished("promoted"), build)).toMatch(/Run finished: promoted.*class="recap"/s);
    for (const status of ["rolled_back", "failed"]) expect(renderEvent(finished(status), build)).not.toContain("recap");
    expect(renderEvent({ ...finished("promoted"), run: undefined } as HarnessEvent, build)).not.toContain("recap");
    expect(renderEvent(event("run.promoted", { status: "promoted" }), build)).not.toContain("recap");
    expect(renderEvent(finished("promoted"), () => { throw new Error("log unreadable"); })).toBe(render(finished("promoted")));
  });

  it("styles with theme variables only, each part looking different", () => {
    const css = /<style>([\s\S]*)<\/style>/.exec(html(false))![1]!;
    const rules = css.split("\n").filter((l) => l.includes(".recap"));
    expect(rules.length).toBeGreaterThan(5);
    for (const r of rules) {
      expect(r.match(/var\(--[\w-]+/g)?.every((v) => v.startsWith("var(--vscode-")) ?? true).toBe(true);
      expect(r).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
    const fills = ["models", "tests", "you", "other"].map((k) => new RegExp(`\\.s-${k} \\{ background: ([^;]+);`).exec(css)![1]);
    expect(new Set(fills).size).toBe(4);
  });
});

describe("message bar look", () => {
  const page = html(false);

  it("draws the action button as a filled square that only reacts to the pointer when enabled", () => {
    expect(page).toMatch(/#composer #action \{[^}]*background: var\(--vscode-button-background\);[^}]*border: 1px solid var\(--vscode-button-border/);
    expect(page).toContain('#composer #action[data-mode="start"]:hover:not(:disabled)');
  });

  it("uses inline SVG icons and gives the preview button a tooltip", () => {
    expect(page).not.toContain("📄");
    expect(page).not.toContain(">×<");
    expect(page).toContain(`title="Preview ' + esc(a.name)`);
  });
});

describe("webview script", () => {
  it("collapses a finished agent once and scrolls only a reader at the bottom", () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(html(false))![1]!;
    const stub = (): any => ({ innerHTML: "", classList: { toggle() {} }, dataset: {}, children: [] as unknown[], setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], appendChild(c: unknown) { this.children.push(c); } });
    const log = stub();
    let handler: ((m: { data: unknown }) => void) | undefined;
    let scrolls = 0;
    const window = { innerHeight: 100, scrollY: 0, addEventListener: (_: string, h: typeof handler) => (handler = h), scrollTo: () => scrolls++ };
    const body = { classList: { toggle() {} }, scrollHeight: 100 };
    runInNewContext(script, { acquireVsCodeApi: () => ({ postMessage() {} }), document: { getElementById: (id: string) => (id === "log" ? log : stub()), createElement: stub, body }, window, setInterval: () => 0, Date });
    const send = (extra: object) => handler!({ data: { type: "live", blocks: [{ agent: "a", head: "h", since: 0, steps: [{ id: "s", html: "x" }], dropped: [], ...extra }] } });
    send({});
    const el = log.children[0];
    expect([el.open, scrolls]).toEqual([true, 1]);
    body.scrollHeight = 1000; // the reader is now far from the bottom
    send({ end: 65_000 });
    expect([el.open, scrolls, log.children.length]).toEqual([false, 1, 1]);
    expect(el.children[0].children[1].textContent).toBe("1:05");
    el.open = true;
    send({ end: 65_000 });
    expect(el.open).toBe(true);
  });

  it("inserts the rendered HTML in the right kind of box", () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(html(false))![1]!;
    const stub = () => ({ innerHTML: "", className: "", classList: { toggle() {} }, dataset: {}, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const appended: Array<ReturnType<typeof stub>> = [];
    const log = { ...stub(), appendChild: (el: ReturnType<typeof stub>) => appended.push(el) };
    let handler: ((m: { data: unknown }) => void) | undefined;
    runInNewContext(script, {
      acquireVsCodeApi: () => ({ postMessage() {} }),
      document: { getElementById: (id: string) => (id === "log" ? log : stub()), createElement: stub, body: { classList: { toggle() {} }, scrollHeight: 0 } },
      window: { addEventListener: (t: string, h: typeof handler) => { if (t === "message") handler = h; }, scrollTo() {} },
      setInterval: () => 0,
      Date,
    });
    for (const type of ["approval.requested", "warning"]) handler!({ data: { type: "event", event: event(type, {}), html: `<p>${type}</p>` } });
    handler!({ data: { type: "event", event: event("lock.acquired", {}) } });
    expect(appended.map((el) => [el.className, el.innerHTML])).toEqual([["approval", "<p>approval.requested</p>"], ["msg", "<p>warning</p>"]]);
  });
});

describe("message bar", () => {
  const load = (showRaw = false) => {
    const script = /<script>([\s\S]*)<\/script>/.exec(html(showRaw))![1]!;
    const els = new Map<string, any>();
    const stub = (): any => {
      const attrs: Record<string, string> = {};
      return { innerHTML: "", textContent: "", value: "", placeholder: "", disabled: false, dataset: {}, handlers: {} as Record<string, () => void>, attrs, style: {}, scrollHeight: 0,
        classList: { toggle() {} }, setAttribute: (k: string, v: string) => (attrs[k] = v), addEventListener(t: string, h: () => void) { this.handlers[t] = h; }, querySelector: () => null, querySelectorAll: () => [], appendChild() {} };
    };
    const get = (id: string) => { if (!els.has(id)) els.set(id, stub()); return els.get(id); };
    const posted: any[] = [];
    let handler: (m: { data: unknown }) => void;
    const classes = new Set<string>();
    const body = { classList: { toggle: (c: string) => (classes.delete(c) || classes.add(c), classes.has(c)) }, scrollHeight: 0 };
    runInNewContext(script, {
      acquireVsCodeApi: () => ({ postMessage: (m: unknown) => posted.push(m) }),
      document: { getElementById: get, createElement: stub, body },
      window: { addEventListener: (_: string, h: typeof handler) => (handler = h), scrollTo() {} },
      setInterval: () => 0, Date,
    });
    const status = (state: string, extra: object = {}) => handler({ data: { type: "status", status: { state, text: "x", ...extra } } });
    const type = (text: string) => { const p = get("prompt"); p.value = text; p.handlers.input!(); };
    const send = (data: object) => handler({ data: { type: "mcp", ...data } });
    return { get, posted, status, type, classes, send, action: get("action"), prompt: get("prompt") };
  };

  it("disables Start run until the prompt has text", () => {
    const { action, type, posted } = load();
    expect(action.disabled).toBe(true);
    type("   \n");
    expect(action.disabled).toBe(true);
    type("hi");
    expect(action.disabled).toBe(false);
    action.onclick();
    expect(posted).toEqual([{ type: "start", prompt: "hi", attachments: [] }]);
    expect(action.disabled).toBe(true);
  });

  it("shows one button: Cancel while working or waiting, Start otherwise, with the placeholder to match", () => {
    const { action, prompt, status } = load();
    expect([action.dataset.mode, prompt.placeholder]).toEqual(["start", "Send any prompt..."]);
    for (const s of ["working", "waiting"]) {
      status(s);
      expect([action.dataset.mode, action.attrs["aria-label"], action.attrs.title, prompt.placeholder]).toEqual(["cancel", "Cancel run", "Cancel run", "Run in progress. You can draft the next prompt."]);
      expect(action.disabled).toBe(false);
    }
    for (const s of ["idle", "done", "failed"]) {
      status(s);
      expect([action.dataset.mode, action.attrs["aria-label"], prompt.placeholder]).toEqual(["start", "Start run", "Send any prompt..."]);
    }
  });

  it("posts cancel once, stays disabled until the run ends, and keeps the draft", () => {
    const { action, status, type, posted, prompt } = load();
    type("draft");
    status("working");
    action.onclick();
    action.onclick();
    expect(posted).toEqual([{ type: "cancel" }]);
    expect(action.disabled).toBe(true);
    status("working");
    expect(action.disabled).toBe(true);
    expect(prompt.value).toBe("draft");
    status("done");
    expect([action.dataset.mode, action.disabled]).toEqual(["start", false]);
    status("working");
    expect(action.disabled).toBe(false);
  });

  it("redraws the button icon only when its mode changes, so a click is not lost", () => {
    const { action, status } = load();
    status("working");
    action.innerHTML = "untouched";
    status("working");
    status("waiting");
    expect(action.innerHTML).toBe("untouched");
    status("done");
    expect(action.innerHTML).toContain("<svg");
  });

  it("renders Cancel disabled when the status says it is already cancelling", () => {
    const { action, status } = load();
    status("working", { cancelling: true });
    expect([action.dataset.mode, action.disabled]).toEqual(["cancel", true]);
  });

  it("starts the Raw toggle from the setting, flips it, and Roles posts roles", () => {
    for (const on of [true, false]) {
      const out = html(on);
      expect(out).toContain(`id="rawbtn" class="tool" aria-pressed="${on}">Raw o${on ? "n" : "ff"}<`);
      expect(out).not.toContain('id="raw"');
      expect(out).not.toContain("Show raw");
    }
    const { get, classes, posted } = load(false);
    const raw = get("rawbtn");
    raw.onclick();
    expect([raw.attrs["aria-pressed"], raw.textContent, classes.has("showraw")]).toEqual(["true", "Raw on", true]);
    raw.onclick();
    expect([raw.attrs["aria-pressed"], raw.textContent, classes.has("showraw")]).toEqual(["false", "Raw off", false]);
    get("roles").onclick();
    expect(posted).toEqual([{ type: "roles" }]);
  });

  it("lists MCP servers with the CLIs that have them, and posts what is ticked", () => {
    const { get, posted, send } = load();
    const menu = get("mcpmenu"), btn = get("mcpbtn");
    menu.hidden = true;
    btn.onclick();
    expect([menu.hidden, btn.attrs["aria-expanded"], posted]).toEqual([false, "true", [{ type: "mcp" }]]);
    expect(menu.innerHTML).toContain("Checking servers");
    const servers = [{ name: "<Trello>", clis: ["claude"] }, { name: "local", clis: ["claude", "agy"] }];
    send({ selected: ["gone"], servers });
    expect(btn.textContent).toBe("MCP 1");
    expect(menu.innerHTML).toContain("&lt;Trello&gt;");
    expect(menu.innerHTML).toContain('aria-label="Claude only"');
    expect(menu.innerHTML).toContain('aria-label="Claude and Antigravity"');
    expect(menu.innerHTML).toMatch(/data-i="2" checked><span class="name">gone<\/span><span class="dim">not found/);
    menu.innerHTML = "untouched";
    send({ selected: ["gone"] }); // nothing new: no redraw
    expect(menu.innerHTML).toBe("untouched");
    menu.onchange({ target: { dataset: { i: "0" }, checked: true } });
    menu.onchange({ target: { dataset: { i: "2" }, checked: false } });
    expect(posted.at(-1)).toEqual({ type: "mcpSelect", selected: ["<Trello>"] });
    expect(btn.textContent).toBe("MCP 1");
    btn.onclick();
    expect([menu.hidden, btn.attrs["aria-expanded"]]).toEqual([true, "false"]);
  });

  it("labels icon buttons, wraps the toolbar, and uses theme colors only", () => {
    const out = html(false);
    for (const b of out.match(/<button id="(attach|action)"[^>]*>/g)!) expect(b).toMatch(/aria-label="[^"]+" title="[^"]+"/);
    const css = /<style>([\s\S]*)<\/style>/.exec(out)![1]!;
    const rules = /\/\* composer \*\/([\s\S]*)\/\* end composer \*\//.exec(css)![1]!.split("\n").filter((l) => l.trim());
    expect(rules.length).toBeGreaterThan(10);
    for (const r of rules) {
      expect(r.match(/var\(--[\w-]+/g)?.every((v) => v.startsWith("var(--vscode-")) ?? true).toBe(true);
      expect(r).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
    expect(css).toMatch(/#toolbar \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/#composer \{ position: sticky; bottom: 0/);
  });
});
