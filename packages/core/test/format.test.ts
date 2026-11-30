import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../src/events/types.js";
import { finalReviewLines, formatEvent } from "../src/cli/format.js";

describe("formatEvent shelve", () => {
  const shelved = (data: object) => formatEvent({ type: "user.edits_shelved", ts: "", actor: "user", task: "t1", attempt: 1, data } as HarnessEvent)!;

  it("names the ref and the restore command", () => {
    const line = shelved({ ref: "refs/harness/shelves/r1/t1-1", command: "git checkout refs/harness/shelves/r1/t1-1 -- a.ts", files: ["a.ts"], whole_files: [] });
    expect(line).toContain("refs/harness/shelves/r1/t1-1");
    expect(line).toContain("git checkout refs/harness/shelves/r1/t1-1 -- a.ts");
    expect(line).not.toContain("saved whole");
  });

  it("notes the files saved whole when the agent also changed them", () => {
    const line = shelved({ ref: "refs/harness/shelves/r1/t1-1", command: "git checkout X -- a.ts", files: ["a.ts", "b.ts"], whole_files: ["a.ts"] });
    expect(line).toContain("a.ts saved whole, including changes the agent made");
  });
});

describe("finalReviewLines", () => {
  it("shows a notice with the reason when the final review did not run", () => {
    const lines = finalReviewLines({ final_review_error: "backend returned an empty conversation id" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Final review did not run: backend returned an empty conversation id");
  });

  it("renders findings unchanged and no notice when final_review is present", () => {
    const lines = finalReviewLines({
      final_review: { findings: [{ severity: "blocker", rationale: "No docs." }, { severity: "nit", rationale: "Typo." }] },
      final_review_error: "ignored",
    });
    expect(lines).toEqual(["  final review [blocker] No docs.", "  final review [nit] Typo."]);
  });

  it("returns no lines when neither is set", () => {
    expect(finalReviewLines({})).toEqual([]);
  });
});
