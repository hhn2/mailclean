import { effectiveVerdict } from "./classify.ts";
import { parseUnsubscribe } from "./headers.ts";
import type { UnsubscribeOption } from "./headers.ts";
import type { StoredMessage } from "./types.ts";

export interface SenderRow {
  addr: string;
  name: string; // from the most recent message
  total: number;
  marketing: number;
  keep: number; // keep + unsure
  latest: number;
  unsubscribedAt: number | null;
  // From the newest marketing message with a usable header, so Unsubscribe targets the
  // marketing list rather than e.g. account notices; otherwise the newest message with one.
  unsubscribe: UnsubscribeOption;
}

export function groupBySender(msgs: StoredMessage[], unsubscribed: Map<string, number>): SenderRow[] {
  const byAddr = new Map<string, StoredMessage[]>();
  for (const m of msgs) {
    const list = byAddr.get(m.fromAddr);
    if (list) list.push(m);
    else byAddr.set(m.fromAddr, [m]);
  }
  const rows: SenderRow[] = [];
  for (const [addr, list] of byAddr) {
    const sorted = [...list].sort((a, b) => b.date - a.date);
    let marketing = 0;
    let fromMarketing: UnsubscribeOption = { kind: "none" };
    let fromAny: UnsubscribeOption = { kind: "none" };
    for (const m of sorted) {
      const isMarketing = effectiveVerdict(m) === "marketing";
      if (isMarketing) marketing++;
      if (fromMarketing.kind !== "none" || (!isMarketing && fromAny.kind !== "none")) continue;
      const option = parseUnsubscribe(m.listUnsubscribe, m.listUnsubscribePost);
      if (isMarketing) fromMarketing = option;
      if (fromAny.kind === "none") fromAny = option;
    }
    const unsubscribe = fromMarketing.kind !== "none" ? fromMarketing : fromAny;
    rows.push({
      addr,
      name: sorted[0].fromName,
      total: sorted.length,
      marketing,
      keep: sorted.length - marketing,
      latest: sorted[0].date,
      unsubscribedAt: unsubscribed.get(addr) ?? null,
      unsubscribe,
    });
  }
  return rows.sort((a, b) => b.marketing - a.marketing || b.total - a.total);
}
