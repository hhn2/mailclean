import { beforeEach, describe, expect, it } from "vitest";
import { Deleter } from "./deleter.ts";
import { FakeProvider } from "./fake-provider.ts";
import { NeedsSignInError } from "./provider.ts";
import { Store } from "./store.ts";
import type { MessageMeta } from "../core/types.ts";

const ADDR = "newsletter@shop.com";

function mkt(id: string, p: Partial<MessageMeta> = {}): MessageMeta {
  return {
    id,
    threadId: "t" + id,
    fromName: "Shop",
    fromAddr: ADDR,
    subject: "50% off sale",
    date: 1000,
    unread: true,
    labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    listUnsubscribe: "<https://shop.com/u>",
    listUnsubscribePost: "List-Unsubscribe=One-Click",
    ...p,
  };
}
const personal = (id: string) =>
  mkt(id, { fromAddr: ADDR, subject: "Dinner?", labels: ["INBOX"], listUnsubscribe: null, listUnsubscribePost: null });

let store: Store;
let fake: FakeProvider;

function seed(ids: string[]): void {
  const ms = ids.map((i) => mkt(i));
  for (const m of ms) fake.add(m);
  store.upsertMessages(ms);
}

beforeEach(() => {
  store = new Store(":memory:");
  fake = new FakeProvider();
});

describe("Deleter", () => {
  it("rejects an empty address list", () => {
    expect(() => new Deleter(fake, store).start([])).toThrow();
  });

  it("trashes only marketing of chosen senders", async () => {
    seed(["1", "2", "3"]);
    const keep = personal("4");
    const other = mkt("5", { fromAddr: "promo@other.com" });
    fake.add(keep);
    fake.add(other);
    store.upsertMessages([keep, other]);
    const d = new Deleter(fake, store);
    const id = d.start([ADDR]);
    await d.whenIdle();
    expect([...fake.trashed].sort()).toEqual(["1", "2", "3"]);
    expect(store.job(id)?.status).toBe("done");
    expect(store.inboxMessages().map((m) => m.id).sort()).toEqual(["4", "5"]);
  });

  it("snapshot excludes later mail and honors late overrides", async () => {
    seed(["1", "2", "3", "4"]);
    let release!: () => void;
    fake.trashGate = new Promise<void>((r) => (release = r));
    const d = new Deleter(fake, store, 2);
    const id = d.start([ADDR]);
    await new Promise((r) => setTimeout(r, 0));
    const late = mkt("9");
    fake.add(late);
    store.upsertMessages([late]);
    store.setOverride("4", "keep");
    release();
    await d.whenIdle();
    expect([...fake.trashed].sort()).toEqual(["1", "2", "3"]);
    expect(store.job(id)?.trashedIds.sort()).toEqual(["1", "2", "3"]);
    const left = store.inboxMessages().map((m) => m.id).sort();
    expect(left).toEqual(["4", "9"]);
  });

  it("missing ids do not fail the job", async () => {
    seed(["1", "2"]);
    fake.remove("2");
    const d = new Deleter(fake, store);
    const id = d.start([ADDR]);
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("done");
  });

  it("job pauses and resumes after sign-in without re-trashing", async () => {
    seed(["1", "2", "3", "4"]);
    fake.failOn("trash", 2, new NeedsSignInError("sign in"));
    const d = new Deleter(fake, store, 2);
    const id = d.start([ADDR]);
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("paused");
    expect(store.job(id)?.trashedIds).toEqual(["1", "2"]);
    expect(d.lastError(id)).toBe("sign in");
    d.resumePending();
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("done");
    expect(fake.callsTo("trash")).toEqual([[["1", "2"]], [["3", "4"]], [["3", "4"]]]);
    expect([...fake.trashed].sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("other errors pause the job, record nothing for the chunk, keep the message", async () => {
    seed(["1", "2"]);
    fake.failOn("trash", 1, new Error("boom"));
    const d = new Deleter(fake, store);
    const id = d.start([ADDR]);
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("paused");
    expect(store.job(id)?.trashedIds).toEqual([]);
    expect(store.inboxMessages()).toHaveLength(2);
    expect(d.lastError(id)).toBe("boom");
  });

  it("a paused job stops the queue; later jobs wait until resume", async () => {
    seed(["1", "2"]);
    const o = mkt("3", { fromAddr: "promo@other.com" });
    fake.add(o);
    store.upsertMessages([o]);
    fake.failOn("trash", 1, new NeedsSignInError("x"));
    const d = new Deleter(fake, store);
    const a = d.start([ADDR]);
    const b = d.start(["promo@other.com"]);
    await d.whenIdle();
    expect(store.job(a)?.status).toBe("paused");
    expect(store.job(b)?.status).toBe("running");
    expect(fake.callsTo("trash")).toHaveLength(1);
    d.resumePending();
    await d.whenIdle();
    expect(store.job(a)?.status).toBe("done");
    expect(store.job(b)?.status).toBe("done");
  });

  it("resumePending finishes an interrupted job", async () => {
    seed(["1", "2", "3", "4"]);
    const id = store.createJob([ADDR], ["1", "2", "3", "4"]);
    await fake.trash(["1", "2"]);
    store.markTrashed(id, ["1", "2"]);
    store.setInInbox(["1", "2"], false);
    fake.calls = [];
    const d = new Deleter(fake, store, 2);
    d.resumePending();
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("done");
    expect(fake.callsTo("trash")).toEqual([[["3", "4"]]]);
  });

  it("a throwing onProgress does not break the job", async () => {
    seed(["1"]);
    const d = new Deleter(fake, store);
    d.onProgress = () => {
      throw new Error("ui");
    };
    const id = d.start([ADDR]);
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("done");
  });

  it("undoLast restores newest done job only, then the older, then null", async () => {
    seed(["1", "2"]);
    const o = mkt("3", { fromAddr: "promo@other.com" });
    fake.add(o);
    store.upsertMessages([o]);
    const d = new Deleter(fake, store);
    const a = d.start([ADDR]);
    const b = d.start(["promo@other.com"]);
    await d.whenIdle();
    expect(await d.undoLast()).toBe(b);
    expect(store.job(b)?.status).toBe("undone");
    expect(store.job(a)?.status).toBe("done");
    expect(fake.trashed.has("3")).toBe(false);
    expect(fake.trashed.has("1")).toBe(true);
    expect(store.inboxMessages().map((m) => m.id)).toEqual(["3"]);
    expect(await d.undoLast()).toBe(a);
    expect(store.inboxMessages()).toHaveLength(3);
    expect(await d.undoLast()).toBeNull();
  });

  it("undoLast never undoes while a job is running", async () => {
    seed(["1", "2", "3"]);
    const d = new Deleter(fake, store);
    const a = d.start([ADDR]);
    await d.whenIdle();
    let release!: () => void;
    fake.trashGate = new Promise<void>((r) => (release = r));
    const o = mkt("7", { fromAddr: "promo@other.com" });
    fake.add(o);
    store.upsertMessages([o]);
    const b = d.start(["promo@other.com"]);
    expect(await d.undoLast()).toBeNull();
    expect(store.job(a)?.status).toBe("done");
    release();
    await d.whenIdle();
    expect(store.job(b)?.status).toBe("done");
  });

  it("undo failure leaves the job done and propagates", async () => {
    seed(["1"]);
    const d = new Deleter(fake, store);
    const id = d.start([ADDR]);
    await d.whenIdle();
    fake.failOn("untrash", 1, new Error("nope"));
    await expect(d.undoLast()).rejects.toThrow("nope");
    expect(store.job(id)?.status).toBe("done");
    expect(store.inboxMessages()).toHaveLength(0);
  });

  it("skips undo of jobs with nothing trashed", async () => {
    seed(["1"]);
    store.setOverride("1", "keep");
    const d = new Deleter(fake, store);
    const id = d.start([ADDR]);
    expect(id).toBeGreaterThan(0);
    await d.whenIdle();
    expect(store.job(id)?.status).toBe("done");
    expect(await d.undoLast()).toBeNull();
  });

  for (const ticks of [0, 1, 2, 3, 4, 6]) {
    it(`a job started ${ticks} microtasks after the queue goes idle is not stranded`, async () => {
      seed(["1"]);
      const o = mkt("2", { fromAddr: "promo@other.com" });
      fake.add(o);
      store.upsertMessages([o]);
      const d = new Deleter(fake, store);
      let b = 0;
      d.onProgress = () => {
        if (store.job(1)?.status !== "done" || b) return;
        b = -1;
        let n = ticks;
        const go = () => (n-- > 0 ? queueMicrotask(go) : (b = d.start(["promo@other.com"])));
        go();
      };
      d.start([ADDR]);
      await d.whenIdle();
      await new Promise((r) => setTimeout(r, 0));
      await d.whenIdle();
      expect(store.job(b)?.status).toBe("done");
    });

    it(`a job started ${ticks} microtasks after a pause is picked up by resumePending`, async () => {
      seed(["1"]);
      fake.failOn("trash", 1, new Error("x"));
      const d = new Deleter(fake, store);
      let late = 0;
      d.onProgress = () => {
        if (store.job(1)?.status !== "paused" || late) return;
        late = -1;
        let n = ticks;
        const go = () => (n-- > 0 ? queueMicrotask(go) : (late = d.start([ADDR])));
        go();
      };
      d.start([ADDR]);
      await d.whenIdle();
      await new Promise((r) => setTimeout(r, 0));
      await d.whenIdle();
      d.resumePending();
      await d.whenIdle();
      expect(store.jobs().every((j) => j.status === "done" || j.status === "paused")).toBe(true);
      expect(store.jobs().some((j) => j.status === "running")).toBe(false);
    });
  }

  it("a store failure mid-job pauses the job, does not wedge the queue or reject", async () => {
    seed(["1", "2"]);
    const o = mkt("3", { fromAddr: "promo@other.com" });
    fake.add(o);
    store.upsertMessages([o]);
    const unhandled: unknown[] = [];
    const on = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", on);
    const orig = store.markTrashed.bind(store);
    let thrown = false;
    store.markTrashed = (j, ids) => {
      if (!thrown) {
        thrown = true;
        throw new Error("disk full");
      }
      orig(j, ids);
    };
    const d = new Deleter(fake, store);
    const a = d.start([ADDR]);
    await d.whenIdle();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.job(a)?.status).toBe("paused");
    expect(d.lastError(a)).toBe("disk full");
    const b = d.start(["promo@other.com"]);
    await d.whenIdle();
    expect(store.job(b)?.status).toBe("done");
    process.off("unhandledRejection", on);
    expect(unhandled).toEqual([]);
  });
});
