import { describe, expect, it } from "vitest";
import { groupBySender } from "./group.ts";
import type { StoredMessage, Verdict } from "./types.ts";

function sm(id: string, p: Partial<StoredMessage> & { v?: Verdict } = {}): StoredMessage {
  const { v, ...rest } = p;
  return {
    id,
    threadId: "t" + id,
    fromName: "Sender",
    fromAddr: "a@x.com",
    subject: "s",
    date: 0,
    unread: false,
    labels: [],
    listUnsubscribe: null,
    listUnsubscribePost: null,
    rule: { verdict: v ?? "keep", reason: "" },
    modelVerdict: null,
    override: null,
    ...rest,
  };
}

describe("groupBySender", () => {
  it("names the row after the newest message", () => {
    const rows = groupBySender(
      [sm("1", { date: 1, fromName: "Old" }), sm("2", { date: 2, fromName: "New" })],
      new Map(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("New");
    expect(rows[0].latest).toBe(2);
  });

  it("counts marketing and keep (keep includes unsure)", () => {
    const [r] = groupBySender(
      [sm("1", { v: "marketing" }), sm("2", { v: "marketing" }), sm("3", { v: "unsure" }), sm("4", { v: "keep" })],
      new Map(),
    );
    expect(r).toMatchObject({ total: 4, marketing: 2, keep: 2 });
  });

  it("sorts by marketing desc then total desc", () => {
    const rows = groupBySender(
      [
        sm("1", { fromAddr: "a@x.com", v: "keep" }),
        sm("2", { fromAddr: "a@x.com", v: "keep" }),
        sm("3", { fromAddr: "b@x.com", v: "marketing" }),
        sm("4", { fromAddr: "c@x.com", v: "marketing" }),
        sm("5", { fromAddr: "c@x.com", v: "keep" }),
      ],
      new Map(),
    );
    expect(rows.map((r) => r.addr)).toEqual(["c@x.com", "b@x.com", "a@x.com"]);
  });

  it("takes unsubscribe from the newest message with a parseable header", () => {
    const [r] = groupBySender(
      [
        sm("1", { date: 1, listUnsubscribe: "<https://old.example/u>" }),
        sm("2", { date: 2, listUnsubscribe: "<https://new.example/u>" }),
        sm("3", { date: 3 }),
      ],
      new Map(),
    );
    expect(r.unsubscribe).toEqual({ kind: "open", url: "https://new.example/u" });
  });

  it("prefers the newest marketing message's unsubscribe link over a newer non-marketing one", () => {
    const [r] = groupBySender(
      [
        sm("1", { date: 1, v: "marketing", listUnsubscribe: "<https://deals.example/u>" }),
        sm("2", { date: 2, v: "keep", listUnsubscribe: "<https://account-notices.example/u>" }),
        sm("3", { date: 3, v: "unsure", listUnsubscribe: "<https://maybe.example/u>" }),
      ],
      new Map(),
    );
    expect(r.unsubscribe).toEqual({ kind: "open", url: "https://deals.example/u" });
  });

  it("an override to marketing counts as a marketing message for the link", () => {
    const [r] = groupBySender(
      [
        sm("1", { date: 1, v: "keep", listUnsubscribe: "<https://a.example/u>" }),
        sm("2", { date: 2, v: "keep", override: "marketing", listUnsubscribe: "<https://b.example/u>" }),
        sm("3", { date: 3, v: "keep", listUnsubscribe: "<https://c.example/u>" }),
      ],
      new Map(),
    );
    expect(r.unsubscribe).toEqual({ kind: "open", url: "https://b.example/u" });
  });

  it("falls back to other messages when no marketing message has a link", () => {
    const [r] = groupBySender(
      [
        sm("1", { date: 1, v: "marketing" }),
        sm("2", { date: 2, v: "keep", listUnsubscribe: "<https://only.example/u>" }),
      ],
      new Map(),
    );
    expect(r.unsubscribe).toEqual({ kind: "open", url: "https://only.example/u" });
  });

  it("has none when no message has a header", () => {
    const [r] = groupBySender([sm("1")], new Map());
    expect(r.unsubscribe).toEqual({ kind: "none" });
  });

  it("reads unsubscribedAt from the map", () => {
    const rows = groupBySender([sm("1"), sm("2", { fromAddr: "b@x.com" })], new Map([["a@x.com", 99]]));
    const byAddr = Object.fromEntries(rows.map((r) => [r.addr, r.unsubscribedAt]));
    expect(byAddr).toEqual({ "a@x.com": 99, "b@x.com": null });
  });
});
