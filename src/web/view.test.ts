import { describe, expect, it } from "vitest";
import type { SenderRow } from "../core/group.ts";
import { bulkLabel, confirmText, createGuard, createRenderGate, relativeDate, unsubscribeButton } from "./view.ts";

function row(over: Partial<SenderRow> = {}): SenderRow {
  return {
    addr: "a@x.com",
    name: "A",
    total: 10,
    marketing: 5,
    keep: 5,
    latest: 0,
    unsubscribedAt: null,
    unsubscribe: { kind: "none" },
    ...over,
  };
}

describe("bulkLabel", () => {
  it("sums marketing with thousands separators", () => {
    const sel = Array.from({ length: 14 }, (_, i) => row({ addr: `s${i}@x.com`, marketing: i === 0 ? 3912 - 13 * 100 : 100 }));
    expect(bulkLabel(sel)).toBe("Delete marketing from 14 selected senders (3,912 emails)");
  });
  it("uses singular forms", () => {
    expect(bulkLabel([row({ marketing: 1 })])).toBe("Delete marketing from 1 selected sender (1 email)");
  });
});

describe("unsubscribeButton", () => {
  it("disables when there is no option", () => {
    expect(unsubscribeButton(row())).toEqual({
      label: "Unsubscribe",
      icon: "↗",
      disabled: true,
      title: "This sender doesn't offer unsubscribe",
    });
  });
  it("picks icon per kind", () => {
    expect(unsubscribeButton(row({ unsubscribe: { kind: "one-click", url: "u" } })).icon).toBe("⚡");
    expect(unsubscribeButton(row({ unsubscribe: { kind: "open", url: "u" } })).icon).toBe("↗");
    expect(unsubscribeButton(row({ unsubscribe: { kind: "mailto", url: "mailto:a@b" } })).icon).toBe("✉");
    expect(unsubscribeButton(row({ unsubscribe: { kind: "open", url: "u" } })).disabled).toBe(false);
  });
  it("shows the unsubscribed date", () => {
    const at = new Date(2026, 11, 11, 12).getTime();
    const b = unsubscribeButton(row({ unsubscribedAt: at, unsubscribe: { kind: "one-click", url: "u" } }));
    expect(b.label).toBe("Unsubscribed (Dec 11)");
    expect(b.disabled).toBe(true);
  });
});

describe("relativeDate", () => {
  const now = new Date(2026, 11, 11, 15).getTime();
  const day = 86_400_000;
  it("formats", () => {
    expect(relativeDate(now - 1000, now)).toBe("today");
    expect(relativeDate(now - day, now)).toBe("yesterday");
    expect(relativeDate(now - 2 * day, now)).toBe("2 days ago");
    expect(relativeDate(now - 7 * day, now)).toBe("1 week ago");
    expect(relativeDate(now - 15 * day, now)).toBe("2 weeks ago");
    expect(relativeDate(now - 65 * day, now)).toBe("2 months ago");
    expect(relativeDate(now - 400 * day, now)).toBe("1 year ago");
  });
});

describe("confirmText", () => {
  it("lists up to 10 names then and N more", () => {
    const sel = Array.from({ length: 13 }, (_, i) => row({ name: `S${i}`, marketing: 2 }));
    const t = confirmText(sel);
    expect(t).toContain("S0, S1, S2, S3, S4, S5, S6, S7, S8, S9, and 3 more");
    expect(t).not.toContain("S10");
    expect(t).toContain("26 emails");
    expect(t).toContain("Trash");
  });
  it("lists all when 10 or fewer", () => {
    const t = confirmText([row({ name: "A", marketing: 1000 }), row({ name: "B", marketing: 1 })]);
    expect(t).toContain("A and B");
    expect(t).toContain("1,001 emails");
    expect(t).not.toContain("more");
  });
});

describe("createGuard", () => {
  it("ignores re-entry for the same key until settled, even on error", async () => {
    const g = createGuard();
    let release!: () => void;
    let calls = 0;
    const first = g.run("k", () => new Promise<void>((r) => { calls++; release = r; }));
    expect(g.busy("k")).toBe(true);
    expect(await g.run("k", async () => { calls++; })).toBe(false);
    expect(await g.run("other", async () => { calls++; })).toBe(true);
    release();
    expect(await first).toBe(true);
    expect(calls).toBe(2);
    await expect(g.run("k", async () => { throw new Error("x"); })).rejects.toThrow();
    expect(g.busy("k")).toBe(false);
  });
});

describe("createRenderGate", () => {
  it("renders right away when nothing holds it", () => {
    let n = 0;
    const g = createRenderGate(() => n++);
    g.request();
    expect(n).toBe(1);
  });

  it("defers while hovered or pressed, renders once when all holds end", () => {
    let n = 0;
    const g = createRenderGate(() => n++);
    g.hold("hover", true);
    g.request();
    g.request();
    g.hold("press", true);
    g.hold("hover", false);
    expect(n).toBe(0); // still pressed
    g.hold("press", false);
    expect(n).toBe(1);
    g.hold("hover", true);
    g.hold("hover", false);
    expect(n).toBe(1); // nothing pending
  });
});
