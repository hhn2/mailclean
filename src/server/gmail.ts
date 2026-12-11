import type { MessageMeta } from "../core/types.ts";
import { parseFrom } from "../core/headers.ts";
import type { GoogleAuth } from "./auth.ts";
import { NeedsSignInError, type MailProvider } from "./provider.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_TRIES = 5;
const POOL = 20;
const CHUNK = 1000;

export interface GmailOptions {
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface Resp {
  status: number;
  body: any;
}

interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: { headers?: { name: string; value: string }[] };
}

export class GmailProvider implements MailProvider {
  private auth: GoogleAuth;
  private fetchImpl: typeof fetch;
  private backoffMs: number;
  private sleep: (ms: number) => Promise<void>;

  constructor(auth: GoogleAuth, fetchImpl: typeof fetch = fetch, opts: GmailOptions = {}) {
    this.auth = auth;
    this.fetchImpl = fetchImpl;
    this.backoffMs = opts.backoffMs ?? 500;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async request(path: string, init: { method?: string; body?: unknown } = {}): Promise<Resp> {
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const token = await this.auth.accessToken();
      const res = await this.fetchImpl(`${API}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      if (res.status === 401) {
        this.auth.markNeedsSignIn();
        throw new NeedsSignInError("Gmail rejected the access token");
      }
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      const rateLimited =
        res.status === 429 || (res.status === 403 && /rateLimitExceeded/i.test(text));
      if (rateLimited) {
        if (attempt === MAX_TRIES - 1) throw new Error(`Gmail rate limit persisted (${res.status})`);
        await this.sleep(this.backoffMs * 2 ** attempt);
        continue;
      }
      return { status: res.status, body };
    }
    throw new Error("unreachable");
  }

  private ok(r: Resp, what: string): any {
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`Gmail ${what} failed (${r.status}): ${r.body?.error?.message ?? ""}`);
    }
    return r.body;
  }

  async currentHistoryId(): Promise<string> {
    const body = this.ok(await this.request("/profile"), "profile");
    return String(body.historyId);
  }

  async listInboxIds(pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }> {
    const q = new URLSearchParams({ labelIds: "INBOX", maxResults: "500" });
    if (pageToken) q.set("pageToken", pageToken);
    const body = this.ok(await this.request(`/messages?${q}`), "messages.list");
    const out: { ids: string[]; nextPageToken?: string } = {
      ids: (body.messages ?? []).map((m: { id: string }) => m.id),
    };
    if (body.nextPageToken) out.nextPageToken = body.nextPageToken;
    return out;
  }

  async getMeta(ids: string[]): Promise<MessageMeta[]> {
    const results: (MessageMeta | null)[] = new Array(ids.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const i = next++;
        const q =
          "format=metadata" +
          ["From", "Subject", "List-Unsubscribe", "List-Unsubscribe-Post"]
            .map((h) => `&metadataHeaders=${h}`)
            .join("");
        const r = await this.request(`/messages/${encodeURIComponent(ids[i])}?${q}`);
        if (r.status === 404) continue;
        results[i] = toMeta(this.ok(r, "messages.get"));
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, ids.length) }, worker));
    return results.filter((m): m is MessageMeta => m !== null);
  }

  async changesSince(
    historyId: string,
  ): Promise<{ added: string[]; removed: string[]; historyId: string } | "expired"> {
    // Map keeps the last event's direction per id.
    const state = new Map<string, "added" | "removed">();
    const set = (id: string, dir: "added" | "removed") => {
      state.delete(id);
      state.set(id, dir);
    };
    let pageToken: string | undefined;
    let latest = historyId;
    do {
      const q = new URLSearchParams({ startHistoryId: historyId, labelId: "INBOX", maxResults: "500" });
      for (const t of ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"]) {
        q.append("historyTypes", t);
      }
      if (pageToken) q.set("pageToken", pageToken);
      const r = await this.request(`/history?${q}`);
      if (r.status === 404) return "expired";
      const body = this.ok(r, "history.list");
      for (const h of body.history ?? []) {
        for (const m of h.messagesAdded ?? []) {
          if ((m.message?.labelIds ?? []).includes("INBOX")) set(m.message.id, "added");
        }
        for (const m of h.labelsAdded ?? []) {
          const ls: string[] = m.labelIds ?? [];
          if (ls.includes("TRASH") || ls.includes("SPAM")) set(m.message.id, "removed");
          else if (ls.includes("INBOX")) set(m.message.id, "added");
        }
        for (const m of h.labelsRemoved ?? []) {
          if ((m.labelIds ?? []).includes("INBOX")) set(m.message.id, "removed");
        }
        for (const m of h.messagesDeleted ?? []) set(m.message.id, "removed");
      }
      if (body.historyId) latest = String(body.historyId);
      pageToken = body.nextPageToken;
    } while (pageToken);
    const added: string[] = [];
    const removed: string[] = [];
    for (const [id, dir] of state) (dir === "added" ? added : removed).push(id);
    return { added, removed, historyId: latest };
  }

  trash(ids: string[]): Promise<void> {
    return this.modify(ids, { addLabelIds: ["TRASH"] });
  }

  untrash(ids: string[]): Promise<void> {
    return this.modify(ids, { removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  }

  private async modify(ids: string[], labels: object): Promise<void> {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const r = await this.request("/messages/batchModify", {
        method: "POST",
        body: { ids: chunk, ...labels },
      });
      if (r.status === 400 || r.status === 404) {
        // an invalid/missing id poisons the batch; go per-id and ignore missing ones
        await this.modifyEach(chunk, labels);
      } else {
        this.ok(r, "batchModify");
      }
    }
  }

  private async modifyEach(ids: string[], labels: object): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        const r = await this.request(`/messages/${encodeURIComponent(id)}/modify`, {
          method: "POST",
          body: labels,
        });
        if (r.status !== 404) this.ok(r, "messages.modify");
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, ids.length) }, worker));
  }
}

function toMeta(m: GmailMessage): MessageMeta {
  const headers = m.payload?.headers ?? [];
  const h = (name: string): string | null =>
    headers.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value ?? null;
  const from = parseFrom(h("From") ?? "");
  const labels = m.labelIds ?? [];
  return {
    id: m.id,
    threadId: m.threadId ?? m.id,
    fromName: from.name,
    fromAddr: from.addr,
    subject: h("Subject") ?? "",
    date: Number(m.internalDate ?? 0),
    unread: labels.includes("UNREAD"),
    labels,
    listUnsubscribe: h("List-Unsubscribe"),
    listUnsubscribePost: h("List-Unsubscribe-Post"),
  };
}
