import { describe, expect, it } from "vitest";
import type { MessageMeta } from "../core/types.ts";
import { FakeProvider } from "./fake-provider.ts";
import { InvalidPageTokenError, NeedsSignInError } from "./provider.ts";
import { Store } from "./store.ts";
import { Syncer } from "./sync.ts";

const meta = (id: string): MessageMeta => ({
  id, threadId: id, fromName: "S", fromAddr: `${id}@x.example`, subject: `s ${id}`,
  date: 1, unread: true, labels: ["INBOX"], listUnsubscribe: null, listUnsubscribePost: null,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => meta(`m${i}`));
const ids = (s: Store) => s.inboxMessages().map((m) => m.id).sort();

describe("Syncer", () => {
  it("full sync stores every inbox message", async () => {
    const p = new FakeProvider(many(1200));
    p.pageSize = 500;
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await s.run();
    expect(store.inboxMessages()).toHaveLength(1200);
    expect(p.callsTo("listInboxIds")).toHaveLength(3);
    expect(store.getKV("historyId")).not.toBeNull();
    expect(store.getKV("fullSync.active")).toBeNull();
    expect(s.status()).toEqual({ phase: "idle", fetched: 1200, error: null });
  });

  it("resumes from saved page token", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("listInboxIds", 2, new Error("boom"));
    const store = new Store(":memory:");
    const s1 = new Syncer(p, store);
    await expect(s1.run()).rejects.toThrow("boom");
    expect(s1.status().error).toBe("boom");
    expect(store.inboxMessages()).toHaveLength(500);
    const s2 = new Syncer(p, store);
    await s2.run();
    expect(store.inboxMessages()).toHaveLength(1200);
    expect(p.callsTo("listInboxIds")).toEqual([[undefined], ["500"], ["500"], ["1000"]]);
  });

  it("pauses on NeedsSignInError and resumes", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("listInboxIds", 2, new NeedsSignInError("signin"));
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await expect(s.run()).rejects.toBeInstanceOf(NeedsSignInError);
    expect(s.status().phase).toBe("paused");
    expect(s.status().error).toBe("signin");
    await s.run();
    expect(s.status()).toEqual({ phase: "idle", fetched: 700, error: null });
    expect(store.inboxMessages()).toHaveLength(1200);
    expect(p.callsTo("listInboxIds")[2]).toEqual(["500"]);
  });

  it("concurrent run() calls share one promise", async () => {
    const s = new Syncer(new FakeProvider(many(3)), new Store(":memory:"));
    expect(s.run()).toBe(s.run());
    await s.run();
  });

  it("incremental applies added and removed", async () => {
    const p = new FakeProvider(many(5));
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await s.run();
    p.add(meta("new1"));
    p.scriptChanges({ added: ["new1"], removed: ["m0", "m1"], historyId: "99" });
    await s.run();
    expect(ids(store)).toEqual(["m2", "m3", "m4", "new1"]);
    expect(store.getKV("historyId")).toBe("99");
    expect(p.callsTo("changesSince").at(-1)).toEqual([String(6)]);
    expect(s.status().phase).toBe("idle");
  });

  it("expired history triggers full resync keeping overrides", async () => {
    const p = new FakeProvider(many(5));
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await s.run();
    store.setOverride("m3", "keep");
    p.remove("m0");
    p.scriptChanges("expired");
    await s.run();
    expect(ids(store)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(store.inboxMessages().find((m) => m.id === "m3")!.override).toBe("keep");
    expect(store.getKV("historyId")).toBe(String(p.historyId));
  });

  it("a message starred elsewhere is re-fetched on refresh and becomes keep", async () => {
    const promo = { ...meta("p1"), labels: ["INBOX", "CATEGORY_PROMOTIONS"], listUnsubscribe: "<mailto:u@x>" };
    const p = new FakeProvider([promo]);
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await s.run();
    expect(store.inboxMessages()[0].rule.verdict).toBe("marketing");
    p.add({ ...promo, labels: [...promo.labels, "STARRED"] }); // same id, now starred
    p.scriptChanges({ added: ["p1"], removed: [], historyId: "50" });
    await s.run();
    expect(store.inboxMessages()[0].rule.verdict).toBe("keep");
  });

  it("a rejected saved page token restarts a fresh full sync once", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("listInboxIds", 2, new Error("boom"));
    const store = new Store(":memory:");
    await expect(new Syncer(p, store).run()).rejects.toThrow("boom");
    expect(store.getKV("fullSync.pageToken")).toBe("500");
    p.failOn("listInboxIds", 3, new InvalidPageTokenError("bad token"));
    const s = new Syncer(p, store);
    await s.run();
    expect(store.inboxMessages()).toHaveLength(1200);
    expect(p.callsTo("listInboxIds")).toEqual([[undefined], ["500"], ["500"], [undefined], ["500"], ["1000"]]);
    expect(store.getKV("fullSync.active")).toBeNull();
    expect(store.getKV("historyId")).not.toBeNull();
    expect(s.status().error).toBeNull();
  });

  it("a second rejected page token after the restart is reported, not looped", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("listInboxIds", 2, new Error("boom"));
    const store = new Store(":memory:");
    await expect(new Syncer(p, store).run()).rejects.toThrow("boom");
    p.failOn("listInboxIds", 3, new InvalidPageTokenError("bad token"));
    p.failOn("listInboxIds", 5, new InvalidPageTokenError("bad again"));
    await expect(new Syncer(p, store).run()).rejects.toThrow("bad again");
  });
});

describe("Syncer.runWithRetry", () => {
  it("retries once after an ordinary failure", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("getMeta", 2, new Error("rate limit persisted"));
    const store = new Store(":memory:");
    const s = new Syncer(p, store);
    await s.runWithRetry();
    expect(store.inboxMessages()).toHaveLength(1200);
    expect(s.status().error).toBeNull();
  });

  it("gives up after the single retry", async () => {
    const p = new FakeProvider(many(1200));
    p.failOn("getMeta", 2, new Error("first"));
    p.failOn("getMeta", 3, new Error("second"));
    const s = new Syncer(p, new Store(":memory:"));
    await expect(s.runWithRetry()).rejects.toThrow("second");
  });

  it("does not retry a sign-in failure", async () => {
    const p = new FakeProvider(many(3));
    p.failOn("listInboxIds", 1, new NeedsSignInError("signin"));
    const s = new Syncer(p, new Store(":memory:"));
    await expect(s.runWithRetry()).rejects.toBeInstanceOf(NeedsSignInError);
    expect(p.callsTo("listInboxIds")).toHaveLength(1);
  });
});
