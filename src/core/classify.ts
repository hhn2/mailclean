import type { MessageMeta, RuleResult, StoredMessage, Verdict } from "./types.ts";

export const TRANSACTIONAL_WORDS = [
  "order", "receipt", "invoice", "shipped", "shipping", "delivered", "delivery",
  "tracking", "confirmation", "reservation", "booking", "payment", "refund",
  "return", "password", "verification code", "security alert", "statement",
  "ticket", "appointment", "purchase", "package", "pickup", "itinerary", "subscription",
  "renewal", "bill", "your account", "sign-in", "code",
];
// Matched as whole tokens of the local-part split on - _ . + (so billing-support@ keeps, border@ doesn't).
export const KEEP_SENDER_PARTS = [
  "orders", "order", "receipts", "billing", "shipping", "auto-confirm", "account", "security",
];
export const KEEP_DOMAIN_SUFFIX = ".edu";
export const MARKETING_LOCAL_PARTS = [
  "news", "newsletter", "marketing", "promo", "deals", "offers", "hello", "info", "email",
];
// Generic senders that schools, clubs and small businesses also use for real mail: half weight,
// so the unsubscribe header plus one of these alone stays unsure.
const GENERIC_LOCAL_PARTS = ["hello", "info", "email"];
// "off" only counts as a discount ("40% off", "$10 off"), never "day off" / "drop off".
export const PROMO_SUBJECT_PATTERNS = [
  "%", "sale", "deal", "new arrivals", "limited time", "exclusive", "last chance", "free shipping",
];
const DISCOUNT_OFF = /\d\s*%?\s*off(?![\p{L}\p{N}])/iu;
const MILD_KEEP_LABELS: [string, string][] = [
  ["IMPORTANT", "marked Important"],
  ["CATEGORY_FORUMS", "Forums tab"],
  ["CATEGORY_PERSONAL", "Primary/Personal tab"],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whole word (or phrase), case-insensitive, optional trailing "s".
const wordRe = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(w)}s?(?![\\p{L}\\p{N}])`, "iu");
// "%" is not a word character, so match it as a plain substring.
const promoRes = [...PROMO_SUBJECT_PATTERNS.map((p) => (p === "%" ? /%/ : wordRe(p))), DISCOUNT_OFF];
const senderPartRes = KEEP_SENDER_PARTS.map((p) => ({
  p,
  re: new RegExp(`(?:^|[-_.+])${escape(p)}(?:$|[-_.+])`, "i"),
}));
const transactionalRes = TRANSACTIONAL_WORDS.map((w) => ({ w, re: wordRe(w) }));

function hardKeep(m: MessageMeta): string | null {
  if (m.labels.includes("STARRED")) return "starred";
  const hit = transactionalRes.find(({ re }) => re.test(m.subject));
  if (hit) return `transactional subject word "${hit.w}"`;
  const [local = "", domain = ""] = m.fromAddr.split("@");
  if (senderPartRes.some(({ re }) => re.test(local))) return `transactional sender "${local}@"`;
  if (domain === KEEP_DOMAIN_SUFFIX.slice(1) || domain.endsWith(KEEP_DOMAIN_SUFFIX)) return "school (.edu) sender";
  return null;
}

export function classifyByRules(m: MessageMeta): RuleResult {
  const keep = hardKeep(m);
  if (keep) return { verdict: "keep", reason: `Kept: ${keep}` };

  const signals: string[] = [];
  let score = 0;
  let strong = 0;
  if (m.labels.includes("CATEGORY_PROMOTIONS")) { signals.push("Promotions tab"); score += 2; strong++; }
  if (m.listUnsubscribe) { signals.push("unsubscribe header"); score += 2; strong++; }
  const local = m.fromAddr.split("@")[0] ?? "";
  if (MARKETING_LOCAL_PARTS.includes(local)) {
    signals.push(`sender "${local}@"`);
    score += GENERIC_LOCAL_PARTS.includes(local) ? 0.5 : 1;
  }
  if (promoRes.some((re) => re.test(m.subject))) { signals.push("promotional subject"); score += 1; }
  const mild = MILD_KEEP_LABELS.filter(([l]) => m.labels.includes(l)).map(([, text]) => text);
  score -= mild.length;

  const list = signals.join(" + ") + (mild.length ? ` (${mild.join(", ")})` : "");
  if (signals.length === 0) return { verdict: "keep", reason: "No marketing signals" };
  if (strong >= 1 && score >= 3) return { verdict: "marketing", reason: `Marketing: ${list}` };
  return { verdict: "unsure", reason: `Unsure: ${list}` };
}

export function effectiveVerdict(m: StoredMessage): Verdict {
  if (m.override) return m.override;
  if (m.rule.verdict === "unsure") return m.modelVerdict ?? "unsure";
  return m.rule.verdict;
}
