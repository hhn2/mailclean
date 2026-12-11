import type { MessageMeta, RuleResult, StoredMessage, Verdict } from "./types.ts";

export const TRANSACTIONAL_WORDS = [
  "order", "receipt", "invoice", "shipped", "shipping", "delivered", "delivery",
  "tracking", "confirmation", "reservation", "booking", "payment", "refund",
  "return", "password", "verification code", "security alert", "statement",
  "ticket", "appointment",
];
export const KEEP_SENDER_PARTS = ["orders", "billing", "auto-confirm", "security"];
export const KEEP_DOMAIN_SUFFIX = ".edu";
export const MARKETING_LOCAL_PARTS = [
  "news", "newsletter", "marketing", "promo", "deals", "offers", "hello", "info", "email",
];
export const PROMO_SUBJECT_PATTERNS = [
  "%", "off", "sale", "deal", "new arrivals", "limited time", "exclusive", "last chance", "free shipping",
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whole word (or phrase), case-insensitive, optional trailing "s".
const wordRe = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(w)}s?(?![\\p{L}\\p{N}])`, "iu");
// "%" is not a word character, so match it as a plain substring.
const promoRes = PROMO_SUBJECT_PATTERNS.map((p) => (p === "%" ? /%/ : wordRe(p)));
const transactionalRes = TRANSACTIONAL_WORDS.map((w) => ({ w, re: wordRe(w) }));

function hardKeep(m: MessageMeta): string | null {
  if (m.labels.includes("STARRED")) return "starred";
  const hit = transactionalRes.find(({ re }) => re.test(m.subject));
  if (hit) return `transactional subject word "${hit.w}"`;
  const [local = "", domain = ""] = m.fromAddr.split("@");
  if (KEEP_SENDER_PARTS.includes(local)) return `transactional sender "${local}@"`;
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
  if (MARKETING_LOCAL_PARTS.includes(local)) { signals.push(`sender "${local}@"`); score += 1; }
  if (promoRes.some((re) => re.test(m.subject))) { signals.push("promotional subject"); score += 1; }
  const important = m.labels.includes("IMPORTANT");
  if (important) score -= 1;

  const list = signals.join(" + ") + (important ? " (marked Important)" : "");
  if (signals.length === 0) return { verdict: "keep", reason: "No marketing signals" };
  if (strong >= 1 && score >= 3) return { verdict: "marketing", reason: `Marketing: ${list}` };
  return { verdict: "unsure", reason: `Unsure: ${list}` };
}

export function effectiveVerdict(m: StoredMessage): Verdict {
  if (m.override) return m.override;
  if (m.rule.verdict === "unsure") return m.modelVerdict ?? "unsure";
  return m.rule.verdict;
}
