import { describe, expect, it } from "vitest";
import { finalReviewLines } from "../src/cli/format.js";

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
