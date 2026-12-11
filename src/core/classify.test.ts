import { describe, expect, it } from "vitest";
import { classifyByRules, effectiveVerdict, TRANSACTIONAL_WORDS } from "./classify.ts";
import type { MessageMeta, RuleResult, StoredMessage, Verdict } from "./types.ts";

function msg(p: Partial<MessageMeta> = {}): MessageMeta {
  return {
    id: "m1",
    threadId: "t1",
    fromName: "Sender",
    fromAddr: "person@example.com",
    subject: "Plain subject",
    date: 0,
    unread: false,
    labels: [],
    listUnsubscribe: null,
    listUnsubscribePost: null,
    ...p,
  };
}

const PROMO = ["CATEGORY_PROMOTIONS"];
const UNSUB = "<mailto:u@example.com>";

const cases: [string, Partial<MessageMeta>, Verdict][] = [
  ["starred wins", { labels: [...PROMO, "STARRED"], listUnsubscribe: UNSUB }, "keep"],
  ["shipped plus discount", { subject: "Your order has shipped — plus 20% off your next", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["order word wins over offer", { subject: "Your exclusive order offer!", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ...TRANSACTIONAL_WORDS.map((w): [string, Partial<MessageMeta>, Verdict] => [
    `transactional word: ${w}`,
    { subject: `About your ${w} today`, labels: PROMO, listUnsubscribe: UNSUB },
    "keep",
  ]),
  ["orders@ sender", { fromAddr: "orders@oldnavy.com", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["billing@ sender", { fromAddr: "billing@shop.com", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["auto-confirm@ sender", { fromAddr: "auto-confirm@amazon.com", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["security@ sender", { fromAddr: "security@bank.com", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["edu domain", { fromAddr: "registrar@university.edu", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["edu subdomain", { fromAddr: "x@cs.school.edu", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["promotions + unsub", { subject: "New arrivals are here", labels: PROMO, listUnsubscribe: UNSUB }, "marketing"],
  ["unsub + news@", { fromAddr: "news@brand.com", listUnsubscribe: UNSUB }, "marketing"],
  ["promotions only", { subject: "Hi there", labels: PROMO }, "unsure"],
  ["promotions + unsub + important", { labels: [...PROMO, "IMPORTANT"], listUnsubscribe: UNSUB }, "marketing"],
  ["promotions + important", { labels: [...PROMO, "IMPORTANT"] }, "unsure"],
  ["no signals", { subject: "Lunch tomorrow?" }, "keep"],
  ["medium signals only", { subject: "40% off everything", fromAddr: "deals@x.com" }, "unsure"],
  // finding 1: spec sender parts, matched as tokens of the local-part
  ["receipts@ sender", { fromAddr: "receipts@shop.com", subject: "Thanks for your purchase!", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["order@ sender", { fromAddr: "order@shop.com", subject: "We got it", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["shipping@ sender", { fromAddr: "shipping@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["account@ sender", { fromAddr: "account@bank.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["billing-support@ token", { fromAddr: "billing-support@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["order-update@ token", { fromAddr: "order-update@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["receipts.us@ token", { fromAddr: "receipts.us@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["newsletter@ is not a hard keep", { fromAddr: "newsletter@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "marketing"],
  ["border@ is not order@", { fromAddr: "border@shop.com", subject: "Hi", labels: PROMO, listUnsubscribe: UNSUB }, "marketing"],
  // finding 4: mailing-list / school mail is never marketing
  ["bake sale on a forum list", { fromAddr: "pta@googlegroups.com", subject: "Day off Friday - bake sale", labels: ["CATEGORY_FORUMS"], listUnsubscribe: UNSUB }, "unsure"],
  ["drop off is not a discount", { fromAddr: "info@school.org", subject: "Drop off times changed", listUnsubscribe: UNSUB }, "unsure"],
  ["package update", { fromAddr: "noreply@x.com", subject: "Your package is on its way", labels: PROMO, listUnsubscribe: UNSUB }, "keep"],
  ["percent off is marketing", { subject: "40% off everything", labels: PROMO, listUnsubscribe: UNSUB }, "marketing"],
  ["dollar off is a promo subject", { subject: "$10 off this weekend", fromAddr: "deals@x.com", listUnsubscribe: UNSUB }, "marketing"],
  ["personal tab is a mild keep", { subject: "Hello", fromAddr: "news@x.com", labels: ["CATEGORY_PERSONAL"], listUnsubscribe: UNSUB }, "unsure"],
  ["repeated subject patterns count once", { subject: "Sale! 40% off, last chance, limited time", labels: [...PROMO, "IMPORTANT"] }, "unsure"],
];

describe("classifyByRules", () => {
  it.each(cases)("%s", (_d, partial, expected) => {
    expect(classifyByRules(msg(partial)).verdict).toBe(expected);
  });

  it("gives a non-empty reason naming the signals", () => {
    const r = classifyByRules(msg({ subject: "New arrivals", labels: PROMO, listUnsubscribe: UNSUB }));
    expect(r.reason).toContain("Promotions tab");
    expect(r.reason).toContain("unsubscribe header");
    for (const [, p] of cases) expect(classifyByRules(msg(p)).reason).not.toBe("");
  });
});

describe("effectiveVerdict", () => {
  const stored = (rule: RuleResult, modelVerdict: StoredMessage["modelVerdict"], override: StoredMessage["override"]): StoredMessage => ({
    ...msg(),
    rule,
    modelVerdict,
    override,
  });
  const unsure: RuleResult = { verdict: "unsure", reason: "x" };

  it("override beats all", () => {
    expect(effectiveVerdict(stored({ verdict: "marketing", reason: "x" }, "marketing", "keep"))).toBe("keep");
  });
  it("unsure uses model verdict", () => {
    expect(effectiveVerdict(stored(unsure, "marketing", null))).toBe("marketing");
  });
  it("unsure with no model stays unsure", () => {
    expect(effectiveVerdict(stored(unsure, null, null))).toBe("unsure");
  });
  it("non-unsure rule ignores model", () => {
    expect(effectiveVerdict(stored({ verdict: "keep", reason: "x" }, "marketing", null))).toBe("keep");
  });
});
