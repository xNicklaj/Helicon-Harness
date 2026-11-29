import type { EventBus } from "../events/bus.js";
import type { CliName } from "../schemas/index.js";
import type { AccountConfig } from "../roles/types.js";
import { Semaphore, sleep } from "../util/async.js";
import { hermes } from "../personas/personas.js";

interface AccountState {
  sem: Semaphore;
  pausedUntil: number;
  backoffS: number;
  cfg: AccountConfig;
  resumeWaiters: Array<() => void>;
  timer?: NodeJS.Timeout;
}

/**
 * Per-account concurrency caps and quota pauses (§6.3–6.4). Quota is per
 * account, so two machines on the same subscription would share one pool
 * (the orchestrator owns this object in distributed mode).
 */
export class AccountPool {
  private accounts = new Map<CliName, AccountState>();
  constructor(
    cfg: Record<CliName, AccountConfig>,
    private bus?: EventBus,
    private now: () => number = Date.now,
  ) {
    for (const [k, c] of Object.entries(cfg) as Array<[CliName, AccountConfig]>) {
      this.accounts.set(k, { sem: new Semaphore(Math.max(1, c.max_concurrency)), pausedUntil: 0, backoffS: c.backoff_initial_s, cfg: c, resumeWaiters: [] });
    }
  }

  private get(a: CliName): AccountState {
    let s = this.accounts.get(a);
    if (!s) {
      s = { sem: new Semaphore(1), pausedUntil: 0, backoffS: 60, cfg: { max_concurrency: 1, backoff_initial_s: 60, backoff_max_s: 3600 }, resumeWaiters: [] };
      this.accounts.set(a, s);
    }
    return s;
  }

  isPaused(a: CliName): boolean {
    return this.get(a).pausedUntil > this.now();
  }

  pausedUntil(a: CliName): number {
    return this.get(a).pausedUntil;
  }

  /** Pause after a quota/rate-limit error; uses the CLI's reset time if known, else exponential backoff. */
  pause(a: CliName, retryAfterS?: number, ids: { run?: string; task?: string } = {}): void {
    const s = this.get(a);
    const secs = retryAfterS ?? s.backoffS;
    s.backoffS = Math.min(s.cfg.backoff_max_s, s.backoffS * 2);
    s.pausedUntil = Math.max(s.pausedUntil, this.now() + secs * 1000);
    const until = new Date(s.pausedUntil).toISOString();
    this.bus?.emit({ type: "quota.paused", ...ids, data: { account: a, until, seconds: secs } });
    this.bus?.emit({ type: "studio.message", ...ids, data: { persona: "Hermes", text: hermes.quotaPaused(a, until), raw: "quota.paused" } });
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => this.resume(a), Math.max(0, s.pausedUntil - this.now()));
    s.timer.unref?.();
  }

  resume(a: CliName): void {
    const s = this.get(a);
    s.pausedUntil = 0;
    if (s.timer) clearTimeout(s.timer);
    s.timer = undefined;
    this.bus?.emit({ type: "quota.resumed", data: { account: a } });
    this.bus?.emit({ type: "studio.message", data: { persona: "Hermes", text: hermes.quotaResumed(a), raw: "quota.resumed" } });
    for (const w of s.resumeWaiters.splice(0)) w();
  }

  /** Successful run: reset the backoff. */
  succeeded(a: CliName): void {
    const s = this.get(a);
    s.backoffS = s.cfg.backoff_initial_s;
  }

  /** Waits until any of the given accounts is unpaused. */
  async waitForAny(accounts: CliName[], signal?: AbortSignal): Promise<void> {
    if (accounts.some((a) => !this.isPaused(a))) return;
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const fire = () => {
        if (done) return;
        done = true;
        resolve();
      };
      for (const a of accounts) this.get(a).resumeWaiters.push(fire);
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("cancelled")), { once: true });
    });
  }

  async acquire(a: CliName, signal?: AbortSignal): Promise<() => void> {
    while (this.isPaused(a)) await this.waitForAny([a], signal);
    const release = await this.get(a).sem.acquire();
    if (this.isPaused(a)) {
      release();
      await sleep(10);
      return this.acquire(a, signal);
    }
    return release;
  }

  dispose(): void {
    for (const s of this.accounts.values()) if (s.timer) clearTimeout(s.timer);
  }
}
