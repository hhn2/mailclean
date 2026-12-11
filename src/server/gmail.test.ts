import { describe, expect, it } from "vitest";
import { GmailProvider } from "./gmail.ts";
import { InvalidPageTokenError, NeedsSignInError } from "./provider.ts";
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
  const p = new GmailProvider(auth, f, { backoffMs: 1, random: () => 1, sleep: async (ms) => void sleeps.push(ms) });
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

  it("retries 403 rateLimitExceeded and gives up after 8 tries", async () => {
    let n = 0;
    const { p } = make(() => {
      n++;
      return json(403, { error: { errors: [{ reason: "rateLimitExceeded" }] } });
    });
    await expect(p.getMeta(["m1"])).rejects.toThrow(/rate limit/);
    expect(n).toBe(8);
  });

  it("backs off exponentially with jitter, capped at 32 s", async () => {
    const sleeps: number[] = [];
    const f = (async () => json(429, {})) as unknown as typeof fetch;
    const p = new GmailProvider(auth, f, { backoffMs: 1000, random: () => 1, sleep: async (ms) => void sleeps.push(ms) });
    await expect(p.getMeta(["m1"])).rejects.toThrow(/rate limit/);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 32000]);
    const half: number[] = [];
    const q = new GmailProvider(auth, f, { backoffMs: 1000, random: () => 0, sleep: async (ms) => void half.push(ms) });
    await expect(q.getMeta(["m1"])).rejects.toThrow(/rate limit/);
    expect(half).toEqual([500, 1000, 2000, 4000, 8000, 16000, 16000]);
  });

  it("fetches at most 8 messages at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const { p } = make(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return json(200, msg);
    });
    await p.getMeta(Array.from({ length: 30 }, (_, i) => `m${i}`));
    expect(peak).toBe(8);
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

  it("re-fetches every touched message and decides inbox membership from current labels", async () => {
    // current labels per id; missing = deleted (404)
    const labels: Record<string, string[]> = {
      a: ["INBOX", "UNREAD"],
      b: ["INBOX"],
      x: ["INBOX", "STARRED"], // starred in Gmail after the first sync
      c: ["CATEGORY_UPDATES"], // archived
      sent: ["SENT"],
    };
    const { p, calls } = make((url) => {
      const mm = url.pathname.match(/\/messages\/([^/]+)$/);
      if (mm) {
        const id = decodeURIComponent(mm[1]);
        return labels[id] ? json(200, { id, labelIds: labels[id] }) : json(404, {});
      }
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
      return json(200, { historyId: "30", history: [{ messagesDeleted: [{ message: { id: "d" } }] }] });
    });
    const r = await p.changesSince("10");
    expect(r).toEqual({ added: ["a", "b", "x"], removed: ["sent", "c", "d"], historyId: "30" });
    const hist = calls.filter((c) => c.url.pathname.endsWith("/history"));
    expect(hist[0].url.searchParams.get("labelId")).toBe("INBOX");
    expect(hist[0].url.searchParams.get("startHistoryId")).toBe("10");
    expect(hist[1].url.searchParams.get("pageToken")).toBe("p2");
    const gets = calls.filter((c) => /\/messages\/[^/]+$/.test(c.url.pathname));
    expect(gets.map((c) => c.url.searchParams.get("format"))).toEqual(Array(6).fill("minimal"));
  });
});

describe("changesSince trash/spam/undo", () => {
  function scenario(history: unknown[], labels: Record<string, string[]>) {
    return make((url) => {
      const mm = url.pathname.match(/\/messages\/([^/]+)$/);
      if (mm) return labels[mm[1]] ? json(200, { id: mm[1], labelIds: labels[mm[1]] }) : json(404, {});
      return json(200, { historyId: "9", history });
    }).p;
  }

  it("untrash seen only as labelsRemoved TRASH comes back as added", async () => {
    const p = scenario(
      [
        { labelsAdded: [{ message: { id: "c" }, labelIds: ["TRASH"] }] },
        { labelsRemoved: [{ message: { id: "c" }, labelIds: ["TRASH"] }] },
      ],
      { c: ["INBOX"] },
    );
    expect(await p.changesSince("1")).toEqual({ added: ["c"], removed: [], historyId: "9" });
  });

  it("a trashed or spammed message still carrying INBOX is removed; a deleted one too", async () => {
    const p = scenario(
      [
        { labelsAdded: [{ message: { id: "a" }, labelIds: ["TRASH"] }, { message: { id: "b" }, labelIds: ["SPAM"] }] },
        { messagesDeleted: [{ message: { id: "gone" } }] },
      ],
      { a: ["INBOX", "TRASH"], b: ["INBOX", "SPAM"] },
    );
    expect(await p.changesSince("1")).toEqual({ added: [], removed: ["a", "b", "gone"], historyId: "9" });
  });
});

describe("full sync page token", () => {
  it("400 for a page token rejects with InvalidPageTokenError", async () => {
    const { p } = make(() => json(400, { error: { message: "Invalid pageToken" } }));
    await expect(p.listInboxIds("stale")).rejects.toBeInstanceOf(InvalidPageTokenError);
    await expect(p.listInboxIds()).rejects.not.toBeInstanceOf(InvalidPageTokenError);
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
