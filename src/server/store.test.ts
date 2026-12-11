import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "./store.ts";
import type { MessageMeta } from "../core/types.ts";

function meta(id: string, p: Partial<MessageMeta> = {}): MessageMeta {
  return {
    id,
    threadId: "t" + id,
    fromName: "Shop",
    fromAddr: "deals@shop.com",
    subject: "Sale",
    date: 1000,
    unread: true,
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    listUnsubscribe: "<https://shop.com/u>",
    listUnsubscribePost: "List-Unsubscribe=One-Click",
    ...p,
  };
}

// marketing by rules: promo label + unsubscribe + marketing local-part + promo subject
const MKT = { subject: "50% off sale", fromAddr: "newsletter@shop.com" };

let s: Store;
beforeEach(() => {
  s = new Store(":memory:");
});

describe("Store messages", () => {
  it("round-trips every field", () => {
    const m = meta("1");
    s.upsertMessages([m]);
    const [got] = s.inboxMessages();
    expect(got).toMatchObject(m);
    expect(got.rule.reason).toBeTruthy();
    expect(got.modelVerdict).toBeNull();
    expect(got.override).toBeNull();
  });

  it("round-trips null unsubscribe headers and empty labels", () => {
    s.upsertMessages([meta("1", { listUnsubscribe: null, listUnsubscribePost: null, labels: [], unread: false })]);
    expect(s.inboxMessages()[0]).toMatchObject({ listUnsubscribe: null, listUnsubscribePost: null, labels: [], unread: false });
  });

  it("re-upsert keeps override and modelVerdict", () => {
    s.upsertMessages([meta("1")]);
    s.setOverride("1", "keep");
    s.setModelVerdicts(new Map([["1", "marketing"]]));
    s.upsertMessages([meta("1", { subject: "changed" })]);
    const [got] = s.inboxMessages();
    expect(got.subject).toBe("changed");
    expect(got.override).toBe("keep");
    expect(got.modelVerdict).toBe("marketing");
  });

  it("re-upsert restores inInbox", () => {
    s.upsertMessages([meta("1")]);
    s.setInInbox(["1"], false);
    s.upsertMessages([meta("1")]);
    expect(s.inboxMessages()).toHaveLength(1);
  });

  it("setOverride null clears", () => {
    s.upsertMessages([meta("1")]);
    s.setOverride("1", "keep");
    s.setOverride("1", null);
    expect(s.inboxMessages()[0].override).toBeNull();
  });

  it("marketingIdsFor honors override and inInbox", () => {
    s.upsertMessages([
      meta("1", MKT),
      meta("2", MKT),
      meta("3", MKT),
      meta("4", { fromAddr: "person@home.com", labels: ["INBOX"], listUnsubscribe: null, listUnsubscribePost: null, subject: "hi" }),
      meta("5", { ...MKT, fromAddr: "other@shop.com" }),
    ]);
    expect(s.isMarketing("1")).toBe(true);
    s.setOverride("1", "keep");
    s.setOverride("4", "marketing");
    s.setInInbox(["3"], false);
    expect(s.isMarketing("1")).toBe(false);
    const ids = s.marketingIdsFor(["newsletter@shop.com", "person@home.com"]).sort();
    expect(ids).toEqual(["2", "4"]);
    expect(s.marketingIdsFor([])).toEqual([]);
  });

  it("isMarketing is false for unknown id", () => {
    expect(s.isMarketing("nope")).toBe(false);
  });

  it("messagesFor is inbox only, newest first", () => {
    s.upsertMessages([meta("1", { date: 1 }), meta("2", { date: 3 }), meta("3", { date: 2 }), meta("4", { date: 9, fromAddr: "z@z.com" })]);
    s.setInInbox(["3"], false);
    expect(s.messagesFor("deals@shop.com").map((m) => m.id)).toEqual(["2", "1"]);
  });

  it("setInInbox can restore", () => {
    s.upsertMessages([meta("1")]);
    s.setInInbox(["1"], false);
    expect(s.inboxMessages()).toHaveLength(0);
    s.setInInbox(["1"], true);
    expect(s.inboxMessages()).toHaveLength(1);
  });

  it("pendingModel returns only unsure without model verdict, honoring limit", () => {
    const unsure = { fromAddr: "u@u.com", subject: "hello", listUnsubscribe: null, listUnsubscribePost: null }; // promo label alone: score 2 -> unsure
    s.upsertMessages([
      meta("1", unsure),
      meta("2", unsure),
      meta("3", unsure),
      meta("4", { fromAddr: "p@home.com", labels: ["INBOX"], listUnsubscribe: null, listUnsubscribePost: null, subject: "hi" }),
      meta("5", MKT),
    ]);
    expect(s.inboxMessages().find((m) => m.id === "1")!.rule.verdict).toBe("unsure");
    s.setModelVerdicts(new Map([["2", "keep"]]));
    expect(s.pendingModel(10).map((m) => m.id).sort()).toEqual(["1", "3"]);
    expect(s.pendingModel(1)).toHaveLength(1);
    expect(s.countPendingModel()).toBe(2);
    s.setInInbox(["3"], false);
    expect(s.pendingModel(10).map((m) => m.id)).toEqual(["1"]);
    expect(s.countPendingModel()).toBe(1);
  });

  it("markStale/removeStale deletes only non-re-upserted, keeps overrides", () => {
    s.upsertMessages([meta("1"), meta("2")]);
    s.setOverride("1", "keep");
    s.markStale();
    s.upsertMessages([meta("1")]);
    s.removeStale();
    const all = s.inboxMessages();
    expect(all.map((m) => m.id)).toEqual(["1"]);
    expect(all[0].override).toBe("keep");
  });
});

describe("Store unsubscribed, kv, jobs", () => {
  it("markUnsubscribed / unsubscribedMap", () => {
    s.markUnsubscribed("a@x.com", 5);
    expect(s.unsubscribedMap()).toEqual(new Map([["a@x.com", 5]]));
  });

  it("kv set, overwrite, clear with null", () => {
    expect(s.getKV("k")).toBeNull();
    s.setKV("k", "v");
    expect(s.getKV("k")).toBe("v");
    s.setKV("k", "w");
    expect(s.getKV("k")).toBe("w");
    s.setKV("k", null);
    expect(s.getKV("k")).toBeNull();
  });

  it("job round-trip with union of trashed ids", () => {
    const id = s.createJob(["a@x.com"], ["1", "2", "3"]);
    expect(s.job(id)).toMatchObject({ id, addrs: ["a@x.com"], ids: ["1", "2", "3"], trashedIds: [], status: "running" });
    s.markTrashed(id, ["1", "2"]);
    s.markTrashed(id, ["2", "3"]);
    expect(s.job(id)!.trashedIds.sort()).toEqual(["1", "2", "3"]);
    s.setJobStatus(id, "done");
    expect(s.job(id)!.status).toBe("done");
    expect(typeof s.job(id)!.createdAt).toBe("number");
    expect(s.jobs()).toHaveLength(1);
    expect(s.job(999)).toBeNull();
  });
});
