import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import { createApp } from "./app.ts";
import { WrongAccountError } from "./auth.ts";
import { Deleter } from "./deleter.ts";
import { FakeProvider } from "./fake-provider.ts";
import { ModelPass, OllamaClassifier } from "./model.ts";
import { Store } from "./store.ts";
import { Syncer } from "./sync.ts";
import type { MessageMeta } from "../core/types.ts";

function msg(id: string, p: Partial<MessageMeta> = {}): MessageMeta {
  return {
    id, threadId: "t" + id, fromName: "Shop", fromAddr: "newsletter@shop.com", subject: "50% off sale",
    date: 1000 + Number(id), unread: true, labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    listUnsubscribe: "<https://shop.com/u>", listUnsubscribePost: "List-Unsubscribe=One-Click", ...p,
  };
}

const H = { Host: "127.0.0.1:4747" };
const J = { ...H, "Content-Type": "application/json" };
const post = (app: Hono, path: string, body: unknown = {}) =>
  app.request(path, { method: "POST", headers: J, body: JSON.stringify(body) });

let store: Store, fake: FakeProvider, app: Hono, fetchImpl: ReturnType<typeof vi.fn>;
let authState: { status: string; email: string | null; finish: ReturnType<typeof vi.fn> };

beforeEach(() => {
  store = new Store(":memory:");
  fake = new FakeProvider();
  const ms = [
    msg("1"), msg("2"),
    msg("3", { fromAddr: "friend@x.com", fromName: "Friend", subject: "Dinner?", labels: ["INBOX"], listUnsubscribe: null, listUnsubscribePost: null }),
    msg("4", { fromAddr: "open@y.com", fromName: "Open", listUnsubscribe: "<https://y.com/u>", listUnsubscribePost: null }),
  ];
  for (const m of ms) fake.add(m);
  store.upsertMessages(ms);
  fetchImpl = vi.fn(async () => new Response("", { status: 200 }));
  authState = { status: "ok", email: "me@gmail.com", finish: vi.fn(async () => {}) };
  const auth = {
    status: () => authState.status,
    email: () => authState.email,
    authUrl: (redirect: string) => `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(redirect)}`,
    finish: authState.finish,
  };
  const syncer = new Syncer(fake, store);
  const modelPass = new ModelPass(store, new OllamaClassifier("m", "http://127.0.0.1:1", (async () => { throw new Error("x"); }) as unknown as typeof fetch));
  app = createApp({ store, auth: auth as never, syncer, modelPass, deleter: new Deleter(fake, store), fetchImpl: fetchImpl as unknown as typeof fetch });
});

describe("api", () => {
  it("status shape", async () => {
    const r = await app.request("/api/status", { headers: H });
    const b = await r.json();
    expect(b.auth).toBe("ok");
    expect(b.email).toBe("me@gmail.com");
    expect(b.sync.phase).toBe("idle");
    expect(b.model.state).toBeDefined();
    expect(b.jobs).toEqual([]);
    expect(b.canUndo).toBe(false);
    expect(b.totals).toEqual({ inbox: 4, marketing: 3 });
  });

  it("filters senders by q", async () => {
    const all = await (await app.request("/api/senders", { headers: H })).json();
    expect(all).toHaveLength(3);
    const q = await (await app.request("/api/senders?q=FRIEND", { headers: H })).json();
    expect(q.map((s: { addr: string }) => s.addr)).toEqual(["friend@x.com"]);
    const byAddr = await (await app.request("/api/senders?q=shop.com", { headers: H })).json();
    expect(byAddr).toHaveLength(1);
  });

  it("lists messages for an encoded addr", async () => {
    const r = await app.request("/api/senders/" + encodeURIComponent("newsletter@shop.com") + "/messages", { headers: H });
    const b = await r.json();
    expect(b).toHaveLength(2);
    expect(b[0]).toMatchObject({ verdict: "marketing", overridden: false });
    expect(Object.keys(b[0]).sort()).toEqual(["date", "id", "overridden", "reason", "subject", "verdict"]);
  });

  it("lists messages for an addr containing % (decoded once)", async () => {
    const odd = msg("9", { fromAddr: "100%real@shop.com" });
    fake.add(odd);
    store.upsertMessages([odd]);
    const r = await app.request("/api/senders/" + encodeURIComponent("100%real@shop.com") + "/messages", { headers: H });
    expect(r.status).toBe(200);
    expect((await r.json()).map((m: { id: string }) => m.id)).toEqual(["9"]);
  });

  it("override round-trip changes sender counts", async () => {
    const rows = async () => await (await app.request("/api/senders?q=newsletter", { headers: H })).json();
    expect((await rows())[0].marketing).toBe(2);
    expect((await post(app, "/api/messages/1/override", { verdict: "keep" })).status).toBe(200);
    expect((await rows())[0].marketing).toBe(1);
    await post(app, "/api/messages/1/override", { verdict: null });
    expect((await rows())[0].marketing).toBe(2);
    expect((await post(app, "/api/messages/1/override", { verdict: "bogus" })).status).toBe(400);
  });

  it("override for an unknown id gives 404", async () => {
    expect((await post(app, "/api/messages/nope/override", { verdict: "marketing" })).status).toBe(404);
  });

  it("delete returns marketing count only, status shows job counts", async () => {
    const r = await post(app, "/api/delete", { senders: ["newsletter@shop.com", "friend@x.com"] });
    const b = await r.json();
    expect(b.count).toBe(2);
    expect(typeof b.jobId).toBe("number");
    await (async () => { for (let i = 0; i < 50; i++) await new Promise((x) => setTimeout(x, 5)); })();
    const s = await (await app.request("/api/status", { headers: H })).json();
    expect(s.jobs[0]).toMatchObject({ total: 2, trashed: 2, status: "done", lastError: null });
    expect(s.jobs[0].ids).toBeUndefined();
    expect(s.canUndo).toBe(true);
    expect((await post(app, "/api/delete", { senders: [] })).status).toBe(400);
    const u = await (await post(app, "/api/undo")).json();
    expect(u.jobId).toBe(b.jobId);
  });

  it("unsubscribe one-click marks sender and fetches once", async () => {
    const r = await post(app, "/api/unsubscribe", { sender: "newsletter@shop.com" });
    expect(await r.json()).toEqual({ kind: "one-click", ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.unsubscribedMap().has("newsletter@shop.com")).toBe(true);
  });

  it("unsubscribe one-click failure does not mark", async () => {
    fetchImpl.mockResolvedValueOnce(new Response("", { status: 500 }));
    const r = await post(app, "/api/unsubscribe", { sender: "newsletter@shop.com" });
    expect(await r.json()).toEqual({ kind: "one-click", ok: false });
    expect(store.unsubscribedMap().size).toBe(0);
  });

  it("unsubscribe open returns url and marks, no fetch", async () => {
    const r = await post(app, "/api/unsubscribe", { sender: "open@y.com" });
    expect(await r.json()).toEqual({ kind: "open", url: "https://y.com/u" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.unsubscribedMap().has("open@y.com")).toBe(true);
  });

  it("unsubscribe none gives 400", async () => {
    expect((await post(app, "/api/unsubscribe", { sender: "friend@x.com" })).status).toBe(400);
  });

  it("sync and resume return 202", async () => {
    expect((await post(app, "/api/sync")).status).toBe(202);
    expect((await post(app, "/api/jobs/resume")).status).toBe(202);
  });
});

describe("static", () => {
  it("serves index.html at /", async () => {
    const r = await app.request("/", { headers: H });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("MailClean");
  });
});

describe("guards", () => {
  it("wrong Host gives 403", async () => {
    expect((await app.request("/api/status", { headers: { Host: "evil.com" } })).status).toBe(403);
    expect((await app.request("/api/status", { headers: { Host: "localhost:4747" } })).status).toBe(200);
  });
  it("form-encoded POST gives 415", async () => {
    const r = await app.request("/api/delete", {
      method: "POST", headers: { ...H, "Content-Type": "application/x-www-form-urlencoded" }, body: "senders=a",
    });
    expect(r.status).toBe(415);
  });
});

describe("oauth", () => {
  it("start redirects with a state; callback checks it", async () => {
    const r = await app.request("/oauth/start", { headers: H, redirect: "manual" });
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location")!);
    expect(loc.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4747/oauth/callback");
    const state = loc.searchParams.get("state")!;
    expect(state.length).toBeGreaterThan(10);

    expect((await app.request("/oauth/callback?code=c", { headers: H })).status).toBe(400);
    expect((await app.request("/oauth/callback?code=c&state=nope", { headers: H })).status).toBe(400);
    expect(authState.finish).not.toHaveBeenCalled();
    const ok = await app.request(`/oauth/callback?code=c&state=${state}`, { headers: H, redirect: "manual" });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/");
    expect(authState.finish).toHaveBeenCalledWith("c", "http://127.0.0.1:4747/oauth/callback");
    // single use
    expect((await app.request(`/oauth/callback?code=c&state=${state}`, { headers: H })).status).toBe(400);
  });

  it("refuses a different Google account with a clear message", async () => {
    authState.finish.mockRejectedValueOnce(new WrongAccountError("other@gmail.com", "me@gmail.com"));
    const start = await app.request("/oauth/start", { headers: H, redirect: "manual" });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const r = await app.request(`/oauth/callback?code=c&state=${state}`, { headers: H, redirect: "manual" });
    expect(r.status).toBe(409);
    expect(await r.text()).toBe(
      "You signed in as other@gmail.com but this MailClean is set up for me@gmail.com. Delete the data folder to switch accounts.",
    );
    expect(fake.callsTo("listInboxIds")).toHaveLength(0); // no sync started
  });
});
