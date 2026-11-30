import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessEvent } from "../src/index.js";
import { accept, done, route, scan, setup, task } from "./e2e-helpers.js";

describe("end to end (fake CLIs)", () => {
  it("turns final-review blockers into follow-up tasks when the user picks followup", async () => {
    let resultAsks = 0;
    const { repo, h, f, events } = setup(
      {
        router: [route],
        scanner: [scan],
        planner: [{ questions: [], tasks: [task("t1")] }, { questions: [], tasks: [task("fix-1", [], { files_in_scope: ["docs.md"], checks: ["lint"] })] }],
        plan_reviewer: [{ findings: [], summary: "ok" }],
        worker: [{ structured: done(), writes: { "feature.txt": "good" } }, { structured: done("docs"), writes: { "docs.md": "documented" } }],
        reviewer: [accept],
        final_reviewer: [{ verdict: "reject", findings: [{ severity: "blocker", rationale: "No documentation was added." }], summary: "Missing docs." }, accept],
      },
      {},
      {
        result: (e, h) => {
          resultAsks++;
          expect(e.data.choices).toEqual(resultAsks === 1 ? ["approve", "reject", "followup"] : ["approve", "reject"]);
          h.bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId), choice: resultAsks === 1 ? "followup" : "approve" });
        },
      },
    );
    const s = await h.orchestrator.run({ prompt: "Add the feature with docs" });
    expect(s.status).toBe("promoted");
    expect(s.merged.sort()).toEqual(["fix-1", "t1"]);
    expect(readFileSync(join(repo, "docs.md"), "utf8")).toBe("documented");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(2);
    h.close();
  });

  const frScenario = (final_reviewer: unknown[]) => ({
    router: [route],
    scanner: [scan],
    planner: [{ questions: [], tasks: [task("t1")] }],
    plan_reviewer: [{ findings: [], summary: "ok" }],
    worker: [{ structured: done(), writes: { "feature.txt": "good" } }],
    reviewer: [accept],
    final_reviewer,
  });
  const resultAsk = (events: HarnessEvent[]) => events.find((e) => e.type === "approval.requested" && e.data.kind === "result")!;
  const retryWarnings = (events: HarnessEvent[]) => events.filter((e) => e.type === "warning" && String(e.data.message).includes("retrying once"));

  it("retries the final review once after an infrastructure failure and uses its result", async () => {
    const { h, f, events } = setup(frScenario([{ cliError: "failed to start conversation" }, accept]));
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(1);
    expect(retryWarnings(events)).toHaveLength(1);
    expect(resultAsk(events).data.final_review_error).toBeUndefined();
    h.close();
  });

  it("reports final_review_error at approval after two infrastructure failures, and can still be approved", async () => {
    const { h, f, events } = setup(frScenario([{ cliError: "empty conversation id" }, { cliError: "empty conversation id" }, accept]));
    const s = await h.orchestrator.run({ prompt: "Add the feature" });
    expect(s.status).toBe("promoted");
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    const ask = resultAsk(events);
    expect(String(ask.data.final_review_error)).toContain("empty conversation id");
    expect(ask.data.final_review).toBeUndefined();
    expect(ask.data.choices).toEqual(["approve", "reject"]);
    expect(events.filter((e) => e.type === "final_review.completed")).toHaveLength(0);
    h.close();
  });

  it("does not infra-retry an invalid final-review answer", async () => {
    const { h, f, events } = setup(frScenario([{ structured: { bogus: true } }, { structured: { bogus: true } }, accept]));
    await h.orchestrator.run({ prompt: "Add the feature" });
    expect(retryWarnings(events)).toHaveLength(0);
    // 2 = the invoker's own single resume on an invalid answer (pre-existing); the infra retry would make it 4
    expect(f.calls().filter((c) => c.role === "final_reviewer")).toHaveLength(2);
    expect(String(resultAsk(events).data.final_review_error)).toContain("schema");
    h.close();
  });
});
