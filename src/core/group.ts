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
  unsubscribe: UnsubscribeOption; // from the most recent message whose header parses to non-none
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
    let unsubscribe: UnsubscribeOption = { kind: "none" };
    for (const m of sorted) {
      if (effectiveVerdict(m) === "marketing") marketing++;
      if (unsubscribe.kind === "none") unsubscribe = parseUnsubscribe(m.listUnsubscribe, m.listUnsubscribePost);
    }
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
