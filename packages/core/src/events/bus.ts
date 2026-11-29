import type { EventInput, HarnessEvent, Response } from "./types.js";

export type Listener = (e: HarnessEvent) => void;
export type ResponseListener = (r: Response) => void;

/**
 * Typed event stream + response channel. The core never writes to stdout or
 * reads stdin: the CLI, the VS Code extension and remote daemons subscribe here.
 */
export class EventBus {
  private listeners = new Set<Listener>();
  private responseListeners = new Set<ResponseListener>();
  private pending = new Map<string, (r: Response) => void>();
  /** Responses that arrived before anyone waited for them (synchronous UIs). */
  private early = new Map<string, Response>();
  /** Context merged into every emitted event (project, machine). */
  constructor(public context: { project?: string; machine?: string } = {}) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit<D extends Record<string, unknown>>(input: EventInput<D>): HarnessEvent<D> {
    const e = {
      ...this.context,
      ...input,
      actor: input.actor ?? "harness",
      ts: input.ts ?? new Date().toISOString(),
    } as HarnessEvent<D>;
    for (const l of this.listeners) {
      try {
        l(e as HarnessEvent);
      } catch (err) {
        // A broken subscriber must never break the run.
        queueMicrotask(() => {
          throw err;
        });
      }
    }
    return e;
  }

  /** Subscribers (UI, CLI) push user decisions here. */
  respond(r: Response): void {
    if ("approvalId" in r) {
      const waiter = this.pending.get(r.approvalId);
      if (waiter) {
        this.pending.delete(r.approvalId);
        waiter(r);
      } else {
        this.early.set(r.approvalId, r);
      }
    }
    for (const l of this.responseListeners) l(r);
  }

  onResponse(fn: ResponseListener): () => void {
    this.responseListeners.add(fn);
    return () => this.responseListeners.delete(fn);
  }

  /** Waits for the response to a given approval/question id. */
  waitForResponse(approvalId: string, signal?: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("cancelled"));
      const early = this.early.get(approvalId);
      if (early) {
        this.early.delete(approvalId);
        return resolve(early);
      }
      const onAbort = () => {
        this.pending.delete(approvalId);
        reject(signal?.reason ?? new Error("cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(approvalId, (r) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      });
    });
  }

  /** Emits a request event and waits for its response (waiter registered first). */
  ask<D extends Record<string, unknown> & { approvalId: string }>(input: EventInput<D>, signal?: AbortSignal): Promise<Response> {
    const p = this.waitForResponse(input.data.approvalId, signal);
    this.emit(input);
    return p;
  }

  /** Ids currently waiting for a user response (for UIs that attach late). */
  pendingIds(): string[] {
    return [...this.pending.keys()];
  }
}
