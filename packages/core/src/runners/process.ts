import { spawnSync, type ChildProcess } from "node:child_process";
// On Windows cross-spawn runs shebang scripts as `node <file>` without cmd.exe, so multi-line args survive.
import spawn from "cross-spawn";
import { createInterface } from "node:readline";

export type KillReason = "wall" | "inactivity" | "cancel";

export interface ManagedProcessOptions {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  wallMs: number;
  inactivityMs: number;
  graceMs: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderr?: (chunk: string) => void;
  onSpawn?: (pid: number) => void;
}

export interface ManagedProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  killedBy?: KillReason;
  stderr: string;
  durationMs: number;
  spawnError?: string;
}

/** Kills the whole process group, or the process tree on Windows (no orphaned MCP bridge processes). */
export function killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    // taskkill finds the tree through its live root, and an exited root's pid may already belong to someone else.
    if (child.exitCode !== null || child.signalCode !== null) return;
    // /F: console programs ignore the polite form, and Node's own kill is already forceful here.
    if (spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).status === 0) return;
  }
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Spawns a CLI in its own process group with a watchdog: hard wall-clock
 * limit plus an inactivity limit (no output for N ms). On timeout/cancel:
 * SIGTERM → grace period → SIGKILL on the group.
 */
export function runManaged(o: ManagedProcessOptions): Promise<ManagedProcessResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // detached = own process group (POSIX only). On Windows it drops the console, so every grandchild opens a window.
      child = spawn(o.cmd, o.args, { cwd: o.cwd, env: o.env, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, signal: null, stderr: "", durationMs: 0, spawnError: String(e) });
      return;
    }
    let killedBy: KillReason | undefined;
    let stderr = "";
    let lastActivity = Date.now();
    let killTimer: NodeJS.Timeout | undefined;
    let settled = false;

    const terminate = (why: KillReason) => {
      if (killedBy) return;
      killedBy = why;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child, "SIGKILL"), o.graceMs);
    };

    const wall = setTimeout(() => terminate("wall"), o.wallMs);
    const idle = setInterval(() => {
      if (Date.now() - lastActivity > o.inactivityMs) terminate("inactivity");
    }, Math.max(50, Math.min(5000, Math.floor(o.inactivityMs / 4))));
    const onAbort = () => terminate("cancel");
    o.signal?.addEventListener("abort", onAbort, { once: true });
    if (o.signal?.aborted) onAbort();

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: null, signal: null, stderr, durationMs: Date.now() - started, spawnError: err.message });
    });
    if (child.pid !== undefined) o.onSpawn?.(child.pid);

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      lastActivity = Date.now();
      o.onStdoutLine?.(line);
    });
    child.stderr!.on("data", (d: Buffer) => {
      lastActivity = Date.now();
      const s = d.toString("utf8");
      if (stderr.length < 256_000) stderr += s;
      o.onStderr?.(s);
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(o.stdin ?? "");

    const cleanup = () => {
      clearTimeout(wall);
      clearInterval(idle);
      o.signal?.removeEventListener("abort", onAbort);
    };

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      // make sure nothing in the group survives the leader
      if (killTimer) clearTimeout(killTimer);
      killGroup(child, "SIGKILL");
      resolve({ code, signal, killedBy, stderr, durationMs: Date.now() - started });
    });
  });
}
