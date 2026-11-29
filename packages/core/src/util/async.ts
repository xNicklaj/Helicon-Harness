export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Counting semaphore with FIFO waiters. */
export class Semaphore {
  private waiters: Array<() => void> = [];
  constructor(private permits: number) {}
  get available(): number {
    return this.permits;
  }
  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
      return this.releaser();
    }
    await new Promise<void>((r) => this.waiters.push(r));
    return this.releaser();
  }
  tryAcquire(): (() => void) | undefined {
    if (this.permits > 0) {
      this.permits--;
      return this.releaser();
    }
    return undefined;
  }
  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.permits++;
    };
  }
}

/** Mutex with an owner label (used for the main-checkout lock). */
export class OwnedLock {
  private sem = new Semaphore(1);
  owner: string | undefined;
  async acquire(owner: string): Promise<() => void> {
    const release = await this.sem.acquire();
    this.owner = owner;
    return () => {
      if (this.owner === owner) this.owner = undefined;
      release();
    };
  }
  get held(): boolean {
    return this.owner !== undefined;
  }
}
