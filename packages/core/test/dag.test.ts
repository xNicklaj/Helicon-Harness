import { describe, expect, it } from "vitest";
import { executeDag, checkPlanGraph, type TaskSpec } from "../src/index.js";

const t = (id: string, deps: string[] = []): TaskSpec => ({ id, goal: id, kind: "code", depends_on: deps, files_in_scope: [], acceptance_criteria: ["x"] });

describe("dag", () => {
  it("runs in dependency order with parallelism and skips dependents of failures", async () => {
    const order: string[] = [];
    let live = 0;
    let maxLive = 0;
    const res = await executeDag([t("a"), t("b"), t("c", ["a"]), t("d", ["b"]), t("e", ["d"])], {
      parallel: 2,
      run: async (task) => {
        live++;
        maxLive = Math.max(maxLive, live);
        await new Promise((r) => setTimeout(r, 20));
        order.push(task.id);
        live--;
        return { status: task.id === "b" ? "exhausted" : "merged" };
      },
    });
    expect(maxLive).toBe(2);
    expect(order.indexOf("c")).toBeGreaterThan(order.indexOf("a"));
    expect(res.get("d")!.status).toBe("skipped");
    expect(res.get("e")!.status).toBe("skipped");
    expect(res.get("c")!.status).toBe("merged");
  });

  it("detects bad graphs", () => {
    expect(checkPlanGraph([t("a", ["b"]), t("b", ["a"])])).toEqual(expect.arrayContaining([expect.stringContaining("cycle")]));
    expect(checkPlanGraph([t("a", ["zz"])])).toEqual(["a depends on unknown task zz"]);
    expect(checkPlanGraph([t("a"), t("a")])).toEqual(["duplicate task id a"]);
  });
});
