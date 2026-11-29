import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { html } from "../src/feedHtml.js";

type El = { innerHTML: string; [k: string]: unknown };

/** Runs the webview script with minimal DOM stubs; returns a function that dispatches an event and yields the appended element. */
function webview() {
  const script = /<script>([\s\S]*)<\/script>/.exec(html(false))![1];
  const stub = (): El => ({ innerHTML: "", classList: { toggle() {} }, dataset: {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
  const appended: El[] = [];
  const log = { ...stub(), appendChild: (el: El) => appended.push(el) };
  let handler: ((m: { data: unknown }) => void) | undefined;
  runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById: (id: string) => (id === "log" ? log : stub()), createElement: stub, body: { classList: { toggle() {} }, scrollHeight: 0 } },
    window: { addEventListener: (t: string, h: typeof handler) => { if (t === "message") handler = h; }, scrollTo() {} },
    setInterval: () => 0,
    Date,
  });
  return (data: Record<string, unknown>): string => {
    handler!({ data: { type: "event", event: { type: "approval.requested", ts: "", actor: "harness", data } } });
    return appended.at(-1)!.innerHTML;
  };
}

const result = (extra: object) => ({
  approvalId: "a1", kind: "result", tasks: [{ id: "t1", outcome: "accepted" }], files: ["a.ts"], tokens: { total: 10, wasted: 1 },
  base: "b", integration: "i", choices: ["approve", "reject"], ...extra,
});

describe("feed result approval", () => {
  it("shows the escaped reason when the final review did not run, with choices intact", () => {
    const out = webview()(result({ final_review_error: "boom <>&" }));
    expect(out).toContain('<div class="bad">Final review did not run: boom &lt;&gt;&amp;</div>');
    expect(out).not.toContain("boom <>");
    expect(out).toContain('data-choice="approve"');
    expect(out).toContain("data-deny>reject</button>");
  });

  it("renders findings and no notice when the final review ran", () => {
    const out = webview()(result({ final_review: { findings: [{ severity: "major", rationale: "missing test" }] }, final_review_error: "ignored" }));
    expect(out).toContain("<div>[major] missing test</div>");
    expect(out).not.toContain("Final review did not run");
  });

  it("shows neither notice nor findings when both are absent", () => {
    const out = webview()(result({}));
    expect(out).not.toContain("Final review did not run");
    expect(out).not.toContain("[major]");
    expect(out).toContain('</div><div class="meta">tokens 10, wasted 1</div>');
  });
});
