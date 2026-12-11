import type { Job, Store } from "./store.ts";
import type { MailProvider } from "./provider.ts";

/**
 * Background delete jobs (move to Trash only) with undo.
 *
 * - start(addrs) snapshots marketingIdsFor(addrs) now and returns the job id; start([]) throws.
 *   A snapshot with no marketing mail still creates a job; it completes as "done" with 0 trashed
 *   (and is never undoable).
 * - Jobs run one at a time, FIFO. Per chunk, ids not yet trashed are re-filtered by
 *   store.isMarketing right before provider.trash, so later overrides to keep are honored.
 *   Only ids actually sent are recorded (markTrashed + setInInbox(false)), after trash succeeds.
 * - Any error from trash pauses the job (status "paused"), records nothing for that chunk and
 *   stops the queue; queued jobs stay "running" in the store until resumePending(). The message
 *   is kept in memory and readable via lastError(jobId) (lost on restart).
 * - undoLast() returns null while any job is running/paused.
 */
export class Deleter {
  onProgress?: () => void;

  private queue: number[] = [];
  private active: Promise<void> | null = null;
  private errors = new Map<number, string>();

  private provider: MailProvider;
  private store: Store;
  private chunk: number;

  constructor(provider: MailProvider, store: Store, chunk = 500) {
    this.provider = provider;
    this.store = store;
    this.chunk = chunk;
  }

  start(addrs: string[]): number {
    if (addrs.length === 0) throw new Error("no senders given");
    const id = this.store.createJob(addrs, this.store.marketingIdsFor(addrs));
    this.enqueue(id);
    return id;
  }

  resumePending(): void {
    for (const j of this.store.jobs()) {
      if (j.status === "running" || j.status === "paused") {
        this.errors.delete(j.id);
        this.store.setJobStatus(j.id, "running");
        this.enqueue(j.id);
      }
    }
  }

  jobs(): Job[] {
    return this.store.jobs();
  }

  lastError(jobId: number): string | null {
    return this.errors.get(jobId) ?? null;
  }

  async whenIdle(): Promise<void> {
    while (this.active) await this.active;
  }

  async undoLast(): Promise<number | null> {
    const jobs = this.store.jobs();
    if (jobs.some((j) => j.status === "running" || j.status === "paused")) return null;
    const job = jobs.reverse().find((j) => j.status === "done" && j.trashedIds.length > 0);
    if (!job) return null;
    await this.provider.untrash(job.trashedIds);
    this.store.setInInbox(job.trashedIds, true);
    this.store.setJobStatus(job.id, "undone");
    this.progress();
    return job.id;
  }

  private enqueue(id: number): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    if (!this.active) {
      // deferred so `active` is assigned before drain() can run and clear it
      this.active = Promise.resolve().then(() => this.drain());
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift()!;
        let ok: boolean;
        try {
          ok = await this.run(id);
        } catch (e) {
          // store failure (disk full, locked...): pause best-effort, never wedge the queue
          this.errors.set(id, e instanceof Error ? e.message : String(e));
          try {
            this.store.setJobStatus(id, "paused");
          } catch {
            // job stays "running" in the store; resumePending() will pick it up
          }
          ok = false;
        }
        if (!ok) {
          this.queue = []; // stopped: remaining jobs stay "running" until resumePending()
          return;
        }
      }
    } finally {
      this.active = null; // sync with the last queue check, so a concurrent enqueue is never lost
    }
  }

  /** Returns false if the job paused. */
  private async run(id: number): Promise<boolean> {
    const job = this.store.job(id);
    if (!job || job.status !== "running") return true;
    const done = new Set(job.trashedIds);
    const todo = job.ids.filter((x) => !done.has(x));
    for (let i = 0; i < todo.length; i += this.chunk) {
      const send = todo.slice(i, i + this.chunk).filter((x) => this.store.isMarketing(x));
      if (send.length === 0) continue;
      try {
        await this.provider.trash(send);
      } catch (e) {
        this.errors.set(id, e instanceof Error ? e.message : String(e));
        this.store.setJobStatus(id, "paused");
        this.progress();
        return false;
      }
      this.store.markTrashed(id, send);
      this.store.setInInbox(send, false);
      this.progress();
    }
    this.store.setJobStatus(id, "done");
    this.progress();
    return true;
  }

  private progress(): void {
    try {
      this.onProgress?.();
    } catch {
      // a UI callback must never break a job
    }
  }
}
