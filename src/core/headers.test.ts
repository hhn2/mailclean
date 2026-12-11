import { describe, expect, it } from "vitest";
import { parseFrom, parseUnsubscribe } from "./headers.ts";

describe("parseFrom", () => {
  it.each([
    ["Old Navy <News@OldNavy.com>", { name: "Old Navy", addr: "news@oldnavy.com" }],
    ["news@x.com", { name: "news@x.com", addr: "news@x.com" }],
    ["=?UTF-8?B?7ZWc6rWt?= <a@b.com>", { name: "한국", addr: "a@b.com" }],
    ['"Doe, Jane" <j@d.com>', { name: "Doe, Jane", addr: "j@d.com" }],
    ["=?UTF-8?Q?Caf=C3=A9_Deals?= <c@d.com>", { name: "Café Deals", addr: "c@d.com" }],
    ["=?x-unknown?Q?Hello_World?= <c@d.com>", { name: "=?x-unknown?Q?Hello_World?=", addr: "c@d.com" }],
    ["<Solo@X.com>", { name: "solo@x.com", addr: "solo@x.com" }],
  ])("parses %s", (raw, expected) => {
    expect(parseFrom(raw)).toEqual(expected);
  });

  it("does not throw on garbage", () => {
    expect(parseFrom("<<>>").addr).toBe("");
    expect(parseFrom("").addr).toBe("");
  });
});

describe("parseUnsubscribe", () => {
  const both = "<mailto:u@x.com>, <https://x.com/u?id=1>";
  const post = "List-Unsubscribe=One-Click";

  it("prefers https one-click", () => {
    expect(parseUnsubscribe(both, post)).toEqual({ kind: "one-click", url: "https://x.com/u?id=1" });
  });
  it("opens https without post", () => {
    expect(parseUnsubscribe(both, null)).toEqual({ kind: "open", url: "https://x.com/u?id=1" });
  });
  it("never one-clicks http", () => {
    expect(parseUnsubscribe("<http://x.com/u>", post)).toEqual({ kind: "open", url: "http://x.com/u" });
  });
  it("prefers https over http for one-click", () => {
    expect(parseUnsubscribe("<http://x.com/a>, <https://x.com/b>", post)).toEqual({ kind: "one-click", url: "https://x.com/b" });
  });
  it("mailto only", () => {
    expect(parseUnsubscribe("<mailto:u@x.com>", post)).toEqual({ kind: "mailto", url: "mailto:u@x.com" });
  });
  it("none", () => {
    expect(parseUnsubscribe(null, null)).toEqual({ kind: "none" });
    expect(parseUnsubscribe("garbage", null)).toEqual({ kind: "none" });
  });
  it("tolerates whitespace and newlines", () => {
    expect(parseUnsubscribe("<mailto:u@x.com>,\r\n\t< https://x.com/u?\r\n id=1 >", post)).toEqual({
      kind: "one-click",
      url: "https://x.com/u?id=1",
    });
  });
});
