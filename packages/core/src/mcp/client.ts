import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { killGroup } from "../runners/process.js";

/** Minimal short-lived stdio MCP client (harness → editor MCP between CLI runs). */
export class McpStdioClient {
  private child?: ChildProcess;
  private nextId = 1;
  private waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private spec: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }) {}

  async connect(timeoutMs = 15000): Promise<void> {
    this.child = spawn(this.spec.command, this.spec.args ?? [], {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child.on("error", (e) => this.failAll(e));
    this.child.on("close", () => this.failAll(new Error("MCP server exited")));
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let msg: { id?: number; result?: unknown; error?: { message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const w = this.waiters.get(msg.id);
      if (!w) return;
      this.waiters.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message));
      else w.resolve(msg.result);
    });
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "helicon-harness", version: "0.1.0" } }, timeoutMs);
    this.notify("notifications/initialized", {});
  }

  private failAll(e: Error): void {
    for (const w of this.waiters.values()) w.reject(e);
    this.waiters.clear();
  }

  notify(method: string, params: unknown): void {
    this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  request(method: string, params: unknown, timeoutMs = 60000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async listTools(): Promise<string[]> {
    const r = (await this.request("tools/list", {})) as { tools?: Array<{ name: string }> };
    return (r.tools ?? []).map((t) => t.name);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError?: boolean; content?: unknown }> {
    return (await this.request("tools/call", { name, arguments: args })) as { isError?: boolean; content?: unknown };
  }

  close(): void {
    if (this.child) killGroup(this.child, "SIGTERM");
    this.child = undefined;
  }
}
