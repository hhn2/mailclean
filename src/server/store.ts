import { DatabaseSync } from "node:sqlite";
import { classifyByRules, effectiveVerdict } from "../core/classify.ts";
import type { Decision, MessageMeta, StoredMessage, Verdict } from "../core/types.ts";

export type JobStatus = "running" | "paused" | "done" | "undone";
export interface Job {
  id: number;
  addrs: string[];
  ids: string[];
  trashedIds: string[];
  status: JobStatus;
  createdAt: number;
}

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  date INTEGER NOT NULL,
  unread INTEGER NOT NULL,
  labels TEXT NOT NULL,
  list_unsubscribe TEXT,
  list_unsubscribe_post TEXT,
  rule_verdict TEXT NOT NULL,
  rule_reason TEXT NOT NULL,
  model_verdict TEXT,
  override TEXT,
  in_inbox INTEGER NOT NULL DEFAULT 1,
  stale INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_from_addr ON messages(from_addr);
CREATE TABLE IF NOT EXISTS unsubscribed (addr TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  addrs TEXT NOT NULL,
  ids TEXT NOT NULL,
  trashed_ids TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

function toStored(r: Row): StoredMessage {
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    fromName: r.from_name as string,
    fromAddr: r.from_addr as string,
    subject: r.subject as string,
    date: r.date as number,
    unread: r.unread === 1,
    labels: JSON.parse(r.labels as string) as string[],
    listUnsubscribe: r.list_unsubscribe as string | null,
    listUnsubscribePost: r.list_unsubscribe_post as string | null,
    rule: { verdict: r.rule_verdict as Verdict, reason: r.rule_reason as string },
    modelVerdict: r.model_verdict as Decision | null,
    override: r.override as Decision | null,
  };
}

function toJob(r: Row): Job {
  return {
    id: r.id as number,
    addrs: JSON.parse(r.addrs as string) as string[],
    ids: JSON.parse(r.ids as string) as string[],
    trashedIds: JSON.parse(r.trashed_ids as string) as string[],
    status: r.status as JobStatus,
    createdAt: r.created_at as number,
  };
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  private tx(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  upsertMessages(ms: MessageMeta[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO messages (id, thread_id, from_name, from_addr, subject, date, unread, labels,
        list_unsubscribe, list_unsubscribe_post, rule_verdict, rule_reason, in_inbox, stale)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
      ON CONFLICT(id) DO UPDATE SET
        thread_id = excluded.thread_id, from_name = excluded.from_name, from_addr = excluded.from_addr,
        subject = excluded.subject, date = excluded.date, unread = excluded.unread, labels = excluded.labels,
        list_unsubscribe = excluded.list_unsubscribe, list_unsubscribe_post = excluded.list_unsubscribe_post,
        rule_verdict = excluded.rule_verdict, rule_reason = excluded.rule_reason,
        in_inbox = 1, stale = 0`);
    this.tx(() => {
      for (const m of ms) {
        const rule = classifyByRules(m);
        stmt.run(
          m.id, m.threadId, m.fromName, m.fromAddr, m.subject, m.date, m.unread ? 1 : 0,
          JSON.stringify(m.labels), m.listUnsubscribe, m.listUnsubscribePost, rule.verdict, rule.reason,
        );
      }
    });
  }

  setInInbox(ids: string[], inInbox: boolean): void {
    const stmt = this.db.prepare("UPDATE messages SET in_inbox = ? WHERE id = ?");
    this.tx(() => {
      for (const id of ids) stmt.run(inInbox ? 1 : 0, id);
    });
  }

  inboxMessages(): StoredMessage[] {
    return this.db.prepare("SELECT * FROM messages WHERE in_inbox = 1").all().map(toStored);
  }

  messagesFor(addr: string): StoredMessage[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE in_inbox = 1 AND from_addr = ? ORDER BY date DESC")
      .all(addr)
      .map(toStored);
  }

  marketingIdsFor(addrs: string[]): string[] {
    if (addrs.length === 0) return [];
    const marks = addrs.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM messages WHERE in_inbox = 1 AND from_addr IN (${marks})`)
      .all(...addrs)
      .map(toStored)
      .filter((m) => effectiveVerdict(m) === "marketing")
      .map((m) => m.id);
  }

  isMarketing(id: string): boolean {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    return r !== undefined && effectiveVerdict(toStored(r)) === "marketing";
  }

  /** Returns false when no message has that id. */
  setOverride(id: string, v: Decision | null): boolean {
    return Number(this.db.prepare("UPDATE messages SET override = ? WHERE id = ?").run(v, id).changes) > 0;
  }

  pendingModel(limit: number): StoredMessage[] {
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE in_inbox = 1 AND rule_verdict = 'unsure' AND model_verdict IS NULL LIMIT ?",
      )
      .all(limit)
      .map(toStored);
  }

  countPendingModel(): number {
    const r = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE in_inbox = 1 AND rule_verdict = 'unsure' AND model_verdict IS NULL",
      )
      .get();
    return Number(r?.n ?? 0);
  }

  setModelVerdicts(v: Map<string, Decision>): void {
    const stmt = this.db.prepare("UPDATE messages SET model_verdict = ? WHERE id = ?");
    this.tx(() => {
      for (const [id, d] of v) stmt.run(d, id);
    });
  }

  markStale(): void {
    this.db.exec("UPDATE messages SET stale = 1");
  }

  removeStale(): void {
    this.db.exec("DELETE FROM messages WHERE stale = 1");
  }

  markUnsubscribed(addr: string, at: number): void {
    this.db
      .prepare("INSERT INTO unsubscribed (addr, at) VALUES (?, ?) ON CONFLICT(addr) DO UPDATE SET at = excluded.at")
      .run(addr, at);
  }

  unsubscribedMap(): Map<string, number> {
    const m = new Map<string, number>();
    for (const r of this.db.prepare("SELECT addr, at FROM unsubscribed").all()) m.set(r.addr as string, r.at as number);
    return m;
  }

  getKV(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return r ? (r.value as string) : null;
  }

  setKV(key: string, value: string | null): void {
    if (value === null) this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  createJob(addrs: string[], ids: string[]): number {
    const r = this.db
      .prepare("INSERT INTO jobs (addrs, ids, trashed_ids, status, created_at) VALUES (?, ?, '[]', 'running', ?)")
      .run(JSON.stringify(addrs), JSON.stringify(ids), Date.now());
    return Number(r.lastInsertRowid);
  }

  job(id: number): Job | null {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return r ? toJob(r) : null;
  }

  jobs(): Job[] {
    return this.db.prepare("SELECT * FROM jobs ORDER BY id").all().map(toJob);
  }

  markTrashed(jobId: number, ids: string[]): void {
    const j = this.job(jobId);
    if (!j) return;
    const union = [...new Set([...j.trashedIds, ...ids])];
    this.db.prepare("UPDATE jobs SET trashed_ids = ? WHERE id = ?").run(JSON.stringify(union), jobId);
  }

  setJobStatus(jobId: number, s: JobStatus): void {
    this.db.prepare("UPDATE jobs SET status = ? WHERE id = ?").run(s, jobId);
  }
}
