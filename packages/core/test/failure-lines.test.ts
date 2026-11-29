import { describe, expect, it } from "vitest";
import { failureLines } from "../src/orchestrator/prompts.js";

describe("failureLines", () => {
  it("keeps the failure from the middle of long output, without passing tests or colours", () => {
    const noise = "added 73 packages\n".repeat(500);
    const output = `${noise} \x1b[31m×\x1b[39m git > rebases 60054ms\n   → Test timed out in 60000ms.\n ✓ runner > returns infra for a CLI Error\nsrc/a.ts(1,1): error TS2345: bad type\n${noise}`;
    expect(failureLines([{ failing: [{ preset: "tests", exit_code: 1, output }] }])).toBe(
      "Failing output lines:\nAttempt 1, tests:\n× git > rebases 60054ms\n→ Test timed out in 60000ms.\nsrc/a.ts(1,1): error TS2345: bad type",
    );
  });

  it("adds nothing when no line names a failure", () => {
    expect(failureLines([{ failing: [] }, { failing: [{ preset: "tests", exit_code: 1, output: "boom" }] }])).toBe("");
  });
});
