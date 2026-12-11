import type { MailProvider } from "./provider.ts";
import { InvalidPageTokenError, NeedsSignInError } from "./provider.ts";
import type { Store } from "./store.ts";

export interface SyncStatus {
  phase: "idle" | "full" | "incremental" | "paused";
  fetched: number;
  error: string | null;
}

const K_HISTORY = "historyId";
const K_TOKEN = "fullSync.pageToken";
const K_START = "fullSync.startHistoryId";
const K_ACTIVE = "fullSync.active";

/**
 * Resumable Gmail sync. run() does a full sync if there is no stored historyId, else an
 * incremental one. Only one run at a time: a concurrent call returns the same promise.
 * run() REJECTS on any failure (including NeedsSignInError); status() then carries the error
 * message, and phase is "paused" for sign-in failures or "idle" otherwise. Calling run() again
 * resumes (full sync continues from the saved page token; a rejected saved token restarts a fresh
 * full sync once). Callers use runWithRetry(), which retries once after a non-sign-in failure.
 */
export class Syncer {
  onProgress?: () => void;
  private provider: MailProvider;
  private store: Store;
  private current: Promise<void> | null = null;
  private state: SyncStatus = { phase: "idle", fetched: 0, error: null };

  constructor(provider: MailProvider, store: Store) {
    this.provider = provider;
    this.store = store;
  }

  status(): SyncStatus {
    return { ...this.state };
  }

  run(): Promise<void> {
    if (!this.current) {
      this.current = this.runOnce().finally(() => {
        this.current = null;
      });
    }
    return this.current;
  }

  /** run(), plus one automatic retry after a failure that isn't a sign-in problem. */
  async runWithRetry(): Promise<void> {
    try {
      await this.run();
    } catch (e) {
      if (e instanceof NeedsSignInError) throw e;
      await this.run();
    }
  }

  private progress(): void {
    this.onProgress?.();
  }

  private async runOnce(): Promise<void> {
    this.state = { phase: "idle", fetched: 0, error: null };
    try {
      if (this.store.getKV(K_HISTORY) && this.store.getKV(K_ACTIVE) !== "1") {
        const expired = await this.incremental();
        if (expired) {
          this.store.setKV(K_HISTORY, null);
          await this.full();
        }
      } else {
        await this.full();
      }
      this.state.phase = "idle";
    } catch (e) {
      this.state.error = e instanceof Error ? e.message : String(e);
      this.state.phase = e instanceof NeedsSignInError ? "paused" : "idle";
      throw e;
    } finally {
      this.progress();
    }
  }

  /** Returns true if the stored historyId has expired. */
  private async incremental(): Promise<boolean> {
    this.state.phase = "incremental";
    this.progress();
    const r = await this.provider.changesSince(this.store.getKV(K_HISTORY)!);
    if (r === "expired") return true;
    if (r.added.length > 0) {
      const metas = await this.provider.getMeta(r.added);
      this.store.upsertMessages(metas);
      this.state.fetched += metas.length;
    }
    this.store.setInInbox(r.removed, false);
    this.store.setKV(K_HISTORY, r.historyId);
    return false;
  }

  private async full(): Promise<void> {
    this.state.phase = "full";
    this.progress();
    const resuming = this.store.getKV(K_ACTIVE) === "1" && this.store.getKV(K_TOKEN) !== null;
    try {
      await this.fullPages();
    } catch (e) {
      if (!resuming || !(e instanceof InvalidPageTokenError)) throw e;
      // The saved page token went bad: forget the partial run and start one fresh full sync.
      for (const k of [K_ACTIVE, K_TOKEN, K_START]) this.store.setKV(k, null);
      await this.fullPages();
    }
  }

  private async fullPages(): Promise<void> {
    if (this.store.getKV(K_ACTIVE) !== "1") {
      // Fresh start only: markStale on resume would delete messages already synced.
      this.store.setKV(K_START, await this.provider.currentHistoryId());
      this.store.setKV(K_TOKEN, null);
      this.store.markStale();
      this.store.setKV(K_ACTIVE, "1");
    }
    for (;;) {
      const token = this.store.getKV(K_TOKEN) ?? undefined;
      const page = await this.provider.listInboxIds(token);
      const metas = await this.provider.getMeta(page.ids);
      this.store.upsertMessages(metas);
      this.state.fetched += metas.length;
      this.store.setKV(K_TOKEN, page.nextPageToken ?? null);
      this.progress();
      if (!page.nextPageToken) break;
    }
    this.store.removeStale();
    this.store.setKV(K_HISTORY, this.store.getKV(K_START));
    this.store.setKV(K_START, null);
    this.store.setKV(K_ACTIVE, null);
  }
}
