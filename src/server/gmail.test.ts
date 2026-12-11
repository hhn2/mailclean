import { describe, expect, it } from "vitest";
import { GmailProvider } from "./gmail.ts";
import { NeedsSignInError } from "./provider.ts";
import type { GoogleAuth } from "./auth.ts";

let signInMarks = 0;
const auth = { accessToken: async () => "tok", markNeedsSignIn: () => void signInMarks++ } as unknown as GoogleAuth;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function make(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f = (async (u: string, init: RequestInit) => {
    const url = new URL(u);
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  const sleeps: number[] = [];
  const p = new GmailProvider(auth, f, { backoffMs: 1, sleep: async (ms) => void sleeps.push(ms) });
  return { p, calls, sleeps };
}

const msg = {
  id: "m1",
  threadId: "t1",
  labelIds: ["INBOX", "UNREAD"],
  internalDate: "1700000000000",
  payload: {
    headers: [
      { name: "from", value: "=?UTF-8?B?Q2Fmw6k=?= <News@Cafe.example>" },
      { name: "List-Unsubscribe", value: "<https://x.example/u>" },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ],
  },
};

describe("getMeta", () => {
  it("maps metadata, omits 404s, requests metadata format", async () => {
    const { p, calls } = make((url) =>
      url.pathname.endsWith("/m1") ? json(200, msg) : json(404, { error: { message: "nf" } }),
    );
    const out = await p.getMeta(["m1", "gone"]);
    expect(out).toEqual([
      {
        id: "m1",
        threadId: "t1",
        fromName: "Café",
        fromAddr: "news@cafe.example",
        subject: "",
        date: 1700000000000,
        unread: true,
        labels: ["INBOX", "UNREAD"],
        listUnsubscribe: "<https://x.example/u>",
        listUnsubscribePost: "List-Unsubscribe=One-Click",
      },
    ]);
    const q = calls[0].url.searchParams;
    expect(q.get("format")).toBe("metadata");
    expect(q.getAll("metadataHeaders")).toEqual(["From", "Subject", "List-Unsubscribe", "List-Unsubscribe-Post"]);
  });

  it("retries 429 then succeeds", async () => {
    let n = 0;
    const { p, sleeps } = make(() => (n++ === 0 ? json(429, {}) : json(200, msg)));
    expect(await p.getMeta(["m1"])).toHaveLength(1);
    expect(sleeps).toEqual([1]);
  });

  it("retries 403 rateLimitExceeded and gives up after 5 tries", async () => {
    let n = 0;
    const { p } = make(() => {
      n++;
      return json(403, { error: { errors: [{ reason: "rateLimitExceeded" }] } });
    });
    await expect(p.getMeta(["m1"])).rejects.toThrow(/rate limit/);
    expect(n).toBe(5);
  });

  it("401 rejects with NeedsSignInError", async () => {
    const { p } = make(() => json(401, {}));
    const before = signInMarks;
    await expect(p.getMeta(["m1"])).rejects.toBeInstanceOf(NeedsSignInError);
    expect(signInMarks).toBe(before + 1);
  });
});

describe("changesSince", () => {
  it("404 means expired", async () => {
    const { p } = make(() => json(404, {}));
    expect(await p.changesSince("5")).toBe("expired");
  });

  it("maps history events, last direction wins, follows pages", async () => {
    const { p, calls } = make((url) => {
      if (!url.searchParams.get("pageToken")) {
        return json(200, {
          historyId: "20",
          nextPageToken: "p2",
          history: [
            { messagesAdded: [{ message: { id: "a", labelIds: ["INBOX"] } }, { message: { id: "sent", labelIds: ["SENT"] } }] },
            { labelsAdded: [{ message: { id: "b" }, labelIds: ["INBOX"] }, { message: { id: "x" }, labelIds: ["STARRED"] }] },
            { labelsRemoved: [{ message: { id: "c" }, labelIds: ["INBOX"] }] },
          ],
        });
      }
      return json(200, {
        historyId: "30",
        history: [
          { messagesDeleted: [{ message: { id: "d" } }] },
          { labelsRemoved: [{ message: { id: "a" }, labelIds: ["INBOX"] }] },
          { labelsAdded: [{ message: { id: "c" }, labelIds: ["INBOX"] }] },
        ],
      });
    });
    const r = await p.changesSince("10");
    expect(r).toEqual({ added: ["b", "c"], removed: ["d", "a"], historyId: "30" });
    expect(calls[0].url.searchParams.get("labelId")).toBe("INBOX");
    expect(calls[0].url.searchParams.get("startHistoryId")).toBe("10");
    expect(calls[1].url.searchParams.get("pageToken")).toBe("p2");
  });
});

describe("changesSince trash/spam", () => {
  it("labelsAdded TRASH or SPAM counts as removed, last event wins", async () => {
    const { p } = make(() =>
      json(200, {
        historyId: "9",
        history: [
          { messagesAdded: [{ message: { id: "a", labelIds: ["INBOX"] } }, { message: { id: "b", labelIds: ["INBOX"] } }] },
          { labelsAdded: [{ message: { id: "a" }, labelIds: ["TRASH"] }, { message: { id: "b" }, labelIds: ["SPAM"] }] },
          { labelsAdded: [{ message: { id: "c" }, labelIds: ["TRASH"] }] },
          { labelsRemoved: [{ message: { id: "c" }, labelIds: ["TRASH"] }] },
          { labelsAdded: [{ message: { id: "c" }, labelIds: ["INBOX"] }] },
        ],
      }),
    );
    expect(await p.changesSince("1")).toEqual({ added: ["c"], removed: ["a", "b"], historyId: "9" });
  });
});

describe("trash/untrash", () => {
  it("chunks 2500 ids into 3 batchModify calls", async () => {
    const { p, calls } = make(() => new Response(null, { status: 204 }));
    const ids = Array.from({ length: 2500 }, (_, i) => `id${i}`);
    await p.trash(ids);
    expect(calls).toHaveLength(3);
    const bodies = calls.map((c) => JSON.parse(c.init.body as string));
    expect(bodies.map((b) => b.ids.length)).toEqual([1000, 1000, 500]);
    expect(bodies[0]).toEqual({ ids: ids.slice(0, 1000), addLabelIds: ["TRASH"] });
    expect(calls[0].url.pathname.endsWith("/messages/batchModify")).toBe(true);
  });

  it("untrash restores to INBOX", async () => {
    const { p, calls } = make(() => new Response(null, { status: 204 }));
    await p.untrash(["a"]);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      ids: ["a"],
      removeLabelIds: ["TRASH"],
      addLabelIds: ["INBOX"],
    });
  });

  it("falls back to per-id when batch fails, treating 404 as success", async () => {
    const { p, calls } = make((url) => {
      if (url.pathname.endsWith("batchModify")) return json(400, { error: { message: "Invalid id" } });
      return url.pathname.includes("/gone/") ? json(404, {}) : json(200, {});
    });
    await p.trash(["ok", "gone"]);
    expect(calls.map((c) => c.url.pathname.split("/").slice(-2).join("/"))).toEqual([
      "messages/batchModify",
      "ok/modify",
      "gone/modify",
    ]);
  });
});

describe("listInboxIds / currentHistoryId", () => {
  it("lists 500 per page with token", async () => {
    const { p, calls } = make(() => json(200, { messages: [{ id: "a" }], nextPageToken: "n" }));
    expect(await p.listInboxIds("t")).toEqual({ ids: ["a"], nextPageToken: "n" });
    expect(calls[0].url.searchParams.get("maxResults")).toBe("500");
    expect(calls[0].url.searchParams.get("labelIds")).toBe("INBOX");
    expect(calls[0].url.searchParams.get("pageToken")).toBe("t");
  });
  it("reads history id from profile", async () => {
    const { p } = make(() => json(200, { historyId: 123 }));
    expect(await p.currentHistoryId()).toBe("123");
  });
});
