import type { MessageMeta } from "../core/types.ts";
import type { MailProvider } from "./provider.ts";

type Changes = { added: string[]; removed: string[]; historyId: string } | "expired";

/**
 * In-memory MailProvider for tests (Syncer, Deleter, HTTP API).
 *
 * - Mailbox: `add(meta)` stores a message and puts it in the inbox; `remove(id)` deletes it entirely.
 * - `inbox` is the set of ids currently in INBOX (listInboxIds pages over it in insertion order,
 *   `pageSize` per page, page token = numeric offset as a string).
 * - `trash(ids)` moves ids out of `inbox` into `trashed`; `untrash(ids)` reverses that.
 *   Both ignore unknown ids. If `trashGate` is set, `trash` awaits it after recording the call
 *   and before moving anything, so a test can pause a job mid-flight and release it later.
 * - `historyId` is a number that advances on add/remove/trash/untrash; currentHistoryId() returns it.
 * - `changesSince` returns scripted results via `scriptChanges(...)` (FIFO, one per call); with
 *   nothing scripted it returns no changes at the current historyId.
 * - `calls` logs every provider call as { method, args }.
 * - `failOn(method, nth, err)` makes the nth (1-based, counted per method, including the failing
 *   one) call of `method` throw `err` before doing anything. One-shot per registration.
 */
export class FakeProvider implements MailProvider {
  pageSize = 500;
  historyId = 1;
  inbox = new Set<string>();
  trashed = new Set<string>();
  trashGate?: Promise<void>;
  calls: { method: keyof MailProvider; args: unknown[] }[] = [];

  private mailbox = new Map<string, MessageMeta>();
  private scripted: Changes[] = [];
  private counts = new Map<keyof MailProvider, number>();
  private failures: { method: keyof MailProvider; nth: number; err: Error }[] = [];

  constructor(messages: MessageMeta[] = []) {
    for (const m of messages) this.add(m);
  }

  add(meta: MessageMeta): void {
    this.mailbox.set(meta.id, meta);
    this.inbox.add(meta.id);
    this.historyId++;
  }

  remove(id: string): void {
    this.mailbox.delete(id);
    this.inbox.delete(id);
    this.trashed.delete(id);
    this.historyId++;
  }

  scriptChanges(...results: Changes[]): void {
    this.scripted.push(...results);
  }

  failOn(method: keyof MailProvider, nth: number, err: Error): void {
    this.failures.push({ method, nth, err });
  }

  callsTo(method: keyof MailProvider): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  private enter(method: keyof MailProvider, args: unknown[]): void {
    this.calls.push({ method, args });
    const n = (this.counts.get(method) ?? 0) + 1;
    this.counts.set(method, n);
    const f = this.failures.find((x) => x.method === method && x.nth === n);
    if (f) throw f.err;
  }

  async currentHistoryId(): Promise<string> {
    this.enter("currentHistoryId", []);
    return String(this.historyId);
  }

  async listInboxIds(pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }> {
    this.enter("listInboxIds", [pageToken]);
    const all = [...this.inbox];
    const start = pageToken ? Number(pageToken) : 0;
    const end = start + this.pageSize;
    const out: { ids: string[]; nextPageToken?: string } = { ids: all.slice(start, end) };
    if (end < all.length) out.nextPageToken = String(end);
    return out;
  }

  async getMeta(ids: string[]): Promise<MessageMeta[]> {
    this.enter("getMeta", [ids]);
    return ids.flatMap((id) => {
      const m = this.mailbox.get(id);
      return m ? [m] : [];
    });
  }

  async changesSince(historyId: string): Promise<Changes> {
    this.enter("changesSince", [historyId]);
    return this.scripted.shift() ?? { added: [], removed: [], historyId: String(this.historyId) };
  }

  async trash(ids: string[]): Promise<void> {
    this.enter("trash", [ids]);
    if (this.trashGate) await this.trashGate;
    for (const id of ids) {
      if (!this.mailbox.has(id)) continue;
      this.inbox.delete(id);
      this.trashed.add(id);
    }
    this.historyId++;
  }

  async untrash(ids: string[]): Promise<void> {
    this.enter("untrash", [ids]);
    for (const id of ids) {
      if (!this.mailbox.has(id)) continue;
      this.trashed.delete(id);
      this.inbox.add(id);
    }
    this.historyId++;
  }
}
