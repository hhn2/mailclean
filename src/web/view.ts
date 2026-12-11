import type { SenderRow } from "../core/group.ts";

const nf = new Intl.NumberFormat("en-US");
const plural = (n: number, one: string, many: string) => `${nf.format(n)} ${n === 1 ? one : many}`;
const marketingTotal = (rows: SenderRow[]) => rows.reduce((s, r) => s + r.marketing, 0);

export function bulkLabel(selected: SenderRow[]): string {
  return `Delete marketing from ${plural(selected.length, "selected sender", "selected senders")} (${plural(marketingTotal(selected), "email", "emails")})`;
}

export function unsubscribeButton(row: SenderRow): {
  label: string;
  icon: "⚡" | "↗" | "✉";
  disabled: boolean;
  title: string;
} {
  const kind = row.unsubscribe.kind;
  const icon = kind === "one-click" ? "⚡" : kind === "mailto" ? "✉" : "↗";
  if (row.unsubscribedAt !== null) {
    const d = new Date(row.unsubscribedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return { label: `Unsubscribed (${d})`, icon, disabled: true, title: "You already unsubscribed from this sender" };
  }
  if (kind === "none") {
    return { label: "Unsubscribe", icon, disabled: true, title: "This sender doesn't offer unsubscribe" };
  }
  const title =
    kind === "one-click"
      ? "Unsubscribe in one click"
      : kind === "mailto"
        ? "Opens an email to unsubscribe"
        : "Opens the sender's unsubscribe page";
  return { label: "Unsubscribe", icon, disabled: false, title };
}

export function relativeDate(ms: number, now: number): string {
  const days = Math.max(0, Math.floor((now - ms) / 86_400_000));
  if (days < 1) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 30) return plural(Math.floor(days / 7), "week", "weeks") + " ago";
  if (days < 365) return plural(Math.floor(days / 30), "month", "months") + " ago";
  return plural(Math.floor(days / 365), "year", "years") + " ago";
}

export function confirmText(selected: SenderRow[]): string {
  const names = selected.map((r) => r.name || r.addr);
  const shown = names.slice(0, 10);
  const rest = names.length - shown.length;
  const list =
    rest > 0
      ? `${shown.join(", ")}, and ${rest} more`
      : shown.length > 1
        ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`
        : shown[0];
  return `Move marketing email from ${list} to Trash (${plural(marketingTotal(selected), "email", "emails")})? You can undo this.`;
}

/** Re-entry guard: run(key, fn) ignores calls while a run with the same key is still in flight. */
export function createGuard(): { run(key: string, fn: () => Promise<void>): Promise<boolean>; busy(key: string): boolean } {
  const inflight = new Set<string>();
  return {
    busy: (key) => inflight.has(key),
    async run(key, fn) {
      if (inflight.has(key)) return false;
      inflight.add(key);
      try {
        await fn();
      } finally {
        inflight.delete(key);
      }
      return true;
    },
  };
}

/**
 * Defers background re-renders while the user is pointing at or pressing in the table, so rows
 * can't move under the cursor between aiming and clicking. request() renders now if nothing
 * holds the gate, else once the last hold ends.
 */
export function createRenderGate(render: () => void): {
  request(): void;
  hold(reason: string, on: boolean): void;
} {
  const holds = new Set<string>();
  let pending = false;
  return {
    request() {
      if (holds.size > 0) pending = true;
      else render();
    },
    hold(reason, on) {
      if (on) holds.add(reason);
      else holds.delete(reason);
      if (holds.size === 0 && pending) {
        pending = false;
        render();
      }
    },
  };
}
