import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventBus, HistoryLog, HistoryRecorder, Redactor } from "../src/index.js";
import { tmp } from "./helpers.js";

describe("history log", () => {
  it("hash-chains entries and detects tampering", () => {
    const dir = tmp();
    const log = new HistoryLog(dir);
    for (let i = 0; i < 5; i++) log.append({ type: "warning", ts: new Date().toISOString(), actor: "harness", data: { i } });
    expect(log.verify()).toEqual({ ok: true, count: 5 });
    // reopen continues the chain
    const log2 = new HistoryLog(dir);
    log2.append({ type: "warning", ts: "x", actor: "harness", data: { i: 5 } });
    expect(log2.verify()).toEqual({ ok: true, count: 6 });
    const lines = readFileSync(log.file, "utf8").split("\n");
    lines[2] = lines[2]!.replace('"i":2', '"i":99');
    writeFileSync(log.file, lines.join("\n"));
    const v = new HistoryLog(dir).verify();
    expect(v.ok).toBe(false);
  });

  it("detects deleted entries", () => {
    const dir = tmp();
    const log = new HistoryLog(dir);
    for (let i = 0; i < 3; i++) log.append({ type: "warning", ts: "t", actor: "harness", data: { i } });
    const lines = readFileSync(log.file, "utf8").split("\n").filter(Boolean);
    writeFileSync(log.file, [lines[0], lines[2]].join("\n") + "\n");
    expect(new HistoryLog(dir).verify().ok).toBe(false);
  });

  it("redacts secrets before writing and logs env by name only", () => {
    const dir = tmp();
    const log = new HistoryLog(dir);
    const e = log.append({
      type: "cli.spawned",
      ts: "t",
      actor: "harness",
      data: { args: ["--token", "sk-ant-abcdefghijklmnop12345"], env: { HOME: "/root", SECRET_THING: "hunter2hunter2" }, out: "api_key=abcdef123456 Bearer abcdefghijklmnopqrstu" },
    });
    const raw = readFileSync(log.file, "utf8");
    expect(raw).not.toContain("sk-ant-abcdefghijklmnop12345");
    expect(raw).not.toContain("hunter2hunter2");
    expect(raw).not.toContain("abcdef123456");
    expect(e.data.env).toEqual(["HOME", "SECRET_THING"]);
    expect(e.redactions?.map((r) => r.rule)).toEqual(expect.arrayContaining(["anthropic-key", "env-values", "assignment", "bearer"]));
  });

  it("stores content-addressed blobs and redacts them", () => {
    const log = new HistoryLog(tmp());
    const h = log.putBlob("transcript with sk-ant-zzzzzzzzzzzzzzzzzzzz");
    expect(h).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(log.blobs.get(h)!.toString()).toContain("[REDACTED]");
    expect(log.putBlob("transcript with sk-ant-zzzzzzzzzzzzzzzzzzzz")).toBe(h);
  });

  it("recorder persists bus events and indexes usage with outcomes joined", () => {
    const dir = tmp();
    const bus = new EventBus({ project: "p" });
    const rec = new HistoryRecorder(bus, dir);
    bus.emit({ type: "usage.recorded", run: "r1", task: "t1", attempt: 1, data: { role: "worker", model: "sonnet", input_tokens: 100, output_tokens: 10 } });
    bus.emit({ type: "usage.recorded", run: "r1", task: "t1", attempt: 2, data: { role: "worker", model: "opus", input_tokens: 300, output_tokens: 30 } });
    bus.emit({ type: "attempt.resolved", run: "r1", task: "t1", attempt: 1, data: { outcome: "rejected" } });
    bus.emit({ type: "attempt.resolved", run: "r1", task: "t1", attempt: 2, data: { outcome: "accepted" } });
    expect(rec.log.verify()).toEqual({ ok: true, count: 4 });
    expect(rec.index!.wastedTokens("r1")).toEqual({ wasted: 110, total: 440 });
    const byModel = rec.index!.tokensBy("model");
    expect(byModel[0]).toMatchObject({ key: "opus", input: 300 });
    rec.close();
    // index rebuilds from JSONL
    const rec2 = new HistoryRecorder(new EventBus(), dir);
    expect(rec2.index!.lastSeq).toBe(4);
    rec2.close();
  });

  it("redactor handles literal secrets", () => {
    const r = new Redactor();
    r.addLiteral("dv-token-123456");
    const { value } = r.redact({ s: "auth dv-token-123456 ok" });
    expect(value.s).toBe("auth [REDACTED] ok");
  });
});

void join;

import { EventBus as Bus2 } from "../src/index.js";
describe("event bus", () => {
  it("delivers a response that arrives before the waiter", async () => {
    const bus = new Bus2();
    bus.subscribe((e) => {
      if (e.type === "approval.requested") bus.respond({ type: "approval.granted", approvalId: String(e.data.approvalId) });
    });
    bus.emit({ type: "approval.requested", data: { approvalId: "a1" } });
    const r = await bus.waitForResponse("a1");
    expect(r.type).toBe("approval.granted");
    const r2 = await bus.ask({ type: "approval.requested", data: { approvalId: "a2" } });
    expect(r2.type).toBe("approval.granted");
  });
});
