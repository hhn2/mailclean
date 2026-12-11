import type { SenderRow } from "../core/group.ts";
import { bulkLabel, confirmText, createGuard, createRenderGate, relativeDate, unsubscribeButton } from "./view.ts";

// Types mirror the JSON from src/server/app.ts.
interface JobView {
  id: number;
  addrs?: string[];
  status: "running" | "paused" | "done" | "undone";
  total: number;
  trashed: number;
  lastError: string | null;
  createdAt: number;
}
interface Status {
  auth: "signed_out" | "ok" | "needs_signin";
  email: string | null;
  sync: { phase: "idle" | "full" | "incremental" | "paused"; fetched: number; error: string | null };
  model: { state: "off" | "running" | "idle"; remaining: number };
  jobs: JobView[];
  canUndo: boolean;
  totals: { inbox: number; marketing: number };
}
interface MsgView {
  id: string;
  subject: string;
  date: number;
  verdict: "marketing" | "keep" | "unsure";
  reason: string;
  overridden: boolean;
}

const nf = new Intl.NumberFormat("en-US");
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let status: Status | null = null;
let rows: SenderRow[] = [];
let query = "";
let lastSignature = "";
let pollTimer: number | undefined;
const selected = new Set<string>();
const expanded = new Map<string, MsgView[]>();
const guard = createGuard();
const names = new Map<string, string>(); // addr -> display name, so finished rows can still be labelled
// Background polls must not move rows under the cursor: their re-renders wait for pointerleave/pointerup.
const tableGate = createRenderGate(() => renderTable());
let netError: string | null = null; // the "couldn't reach MailClean" text currently shown, if any

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: { text?: string; cls?: string; title?: string } = {},
  ...kids: (Node | null)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (opts.text !== undefined) e.textContent = opts.text;
  if (opts.cls) e.className = opts.cls;
  if (opts.title) e.title = opts.title;
  for (const k of kids) if (k) e.appendChild(k);
  return e;
}

function button(label: string, onClick: () => void, opts: { cls?: string; title?: string; disabled?: boolean } = {}) {
  const b = el("button", { text: label, cls: opts.cls, title: opts.title });
  b.type = "button";
  b.disabled = opts.disabled ?? false;
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

function showError(msg: string | null): void {
  const box = $("error");
  box.textContent = msg ?? "";
  box.hidden = !msg;
}

/** POST/GET JSON. Never throws; failures set a visible error line and return null. */
async function api<T>(path: string, what: string, body?: unknown): Promise<T | null> {
  try {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000), // a hung request must not stall polling
    });
    if (!res.ok) {
      showError(`${what} didn't work (the server said ${res.status}). Please try again.`);
      return null;
    }
    return (await res.json()) as T;
  } catch {
    netError = `${what} didn't work: couldn't reach MailClean. Is it still running?`;
    showError(netError);
    return null;
  }
}

async function loadStatus(fromPoll = false): Promise<void> {
  const s = await api<Status>("/api/status", "Checking status");
  if (!s) return;
  // MailClean answered, so a "couldn't reach" line is stale; other errors stay until the next action.
  if (netError !== null && $("error").textContent === netError) showError(null);
  netError = null;
  status = s;
  renderStatus();
  const sig = `${s.totals.inbox}:${s.totals.marketing}:${s.jobs.map((j) => `${j.id}${j.status}${j.trashed}`).join(",")}`;
  if (sig !== lastSignature) {
    lastSignature = sig;
    await loadSenders(fromPoll);
  }
}

async function loadSenders(fromPoll = false): Promise<void> {
  const r = await api<SenderRow[]>(`/api/senders?q=${encodeURIComponent(query)}`, "Loading senders");
  if (!r) return;
  rows = r;
  for (const row of rows) names.set(row.addr, row.name || row.addr);
  for (const addr of [...selected]) if (!rows.some((x) => x.addr === addr)) selected.delete(addr);
  await Promise.all([...expanded.keys()].map((a) => loadMessages(a)));
  if (fromPoll) tableGate.request();
  else renderTable();
}

async function loadMessages(addr: string): Promise<void> {
  const m = await api<MsgView[]>(`/api/senders/${encodeURIComponent(addr)}/messages`, "Loading emails");
  if (m) expanded.set(addr, m);
}

function schedule(): void {
  window.clearTimeout(pollTimer);
  const busy =
    !!status &&
    (status.sync.phase === "full" ||
      status.sync.phase === "incremental" ||
      status.model.state === "running" ||
      status.jobs.some((j) => j.status === "running"));
  pollTimer = window.setTimeout(tick, busy ? 1000 : 15000);
}

async function tick(): Promise<void> {
  await loadStatus(true);
  schedule();
}

async function refreshNow(): Promise<void> {
  lastSignature = "";
  await loadStatus();
  schedule();
}

// ---------- header, jobs, progress ----------

function renderStatus(): void {
  const s = status!;
  const acct = $("account");
  acct.replaceChildren();
  if (s.auth === "ok") acct.append(el("span", { text: `Gmail: ${s.email ?? "connected"}` }));
  else if (s.auth === "needs_signin") {
    const a = el("a", { text: "Sign in again" });
    a.href = "/oauth/start";
    acct.append(el("span", { text: "Gmail: sign-in expired. " }), a);
  } else {
    const a = el("a", { text: "Connect Gmail" });
    a.href = "/oauth/start";
    acct.append(el("span", { text: "Gmail: not connected. " }), a);
  }

  $("totals").textContent = `${nf.format(s.totals.inbox)} in inbox · ${nf.format(s.totals.marketing)} marketing`;
  $<HTMLButtonElement>("undo").disabled = !s.canUndo;

  // sync + model lines
  const syncing = s.sync.phase === "full" || s.sync.phase === "incremental";
  const prog = $("progress");
  prog.hidden = !syncing;
  prog.classList.add("indeterminate");
  $("sync-line").textContent = syncing
    ? `Syncing… ${nf.format(s.sync.fetched)} emails read`
    : s.sync.phase === "paused"
      ? "Sync paused until you sign in again"
      : s.sync.error
        ? `Last sync failed: ${s.sync.error}`
        : "";
  $("model-line").textContent =
    s.model.state === "running"
      ? `Sorting ${nf.format(s.model.remaining)} unclear emails…`
      : s.model.state === "off"
        ? "Local AI off: unclear emails kept"
        : "";

  renderJobs(s);
}

function renderJobs(s: Status): void {
  const box = $("jobs");
  box.replaceChildren();
  const paused = s.jobs.filter((j) => j.status === "paused");
  for (const j of s.jobs.filter((x) => x.status === "running")) {
    box.append(el("div", { cls: "job" }, el("span", { text: `Deleting… ${nf.format(j.trashed)} of ${nf.format(j.total)} moved to Trash` })));
  }
  for (const j of paused) {
    const kids: Node[] = [
      el("span", { text: `Delete paused (${nf.format(j.trashed)} of ${nf.format(j.total)} moved). ${j.lastError ?? ""}` }),
    ];
    if (s.auth === "needs_signin") {
      const a = el("a", { text: "Sign in again" });
      a.href = "/oauth/start";
      kids.push(a);
    }
    kids.push(button("Retry", retryJobs));
    box.append(el("div", { cls: "job paused" }, ...kids));
  }
  // Multi-sender done job that is the undoable one: a summary line (single-sender jobs show on their row).
  const last = lastUndoableJob(s);
  if (last && (last.addrs?.length ?? 0) > 1) {
    box.append(
      el(
        "div",
        { cls: "job" },
        el("span", { cls: "done-note", text: `Deleted ${nf.format(last.trashed)} emails from ${last.addrs!.length} senders` }),
        button("Undo", undo),
      ),
    );
  }
}

/** The job Undo would revert: only while canUndo, the newest done job with something trashed. */
function lastUndoableJob(s: Status): JobView | null {
  if (!s.canUndo) return null;
  const done = s.jobs.filter((j) => j.status === "done" && j.trashed > 0);
  return done.reduce<JobView | null>((a, j) => (!a || j.id > a.id ? j : a), null);
}

// ---------- table ----------

function visibleRows(): SenderRow[] {
  return rows;
}

function renderTable(): void {
  const tbody = $("rows");
  tbody.replaceChildren();
  const s = status;
  const undoable = s ? lastUndoableJob(s) : null;
  const runningAddrs = new Set<string>();
  s?.jobs.filter((j) => j.status === "running" || j.status === "paused").forEach((j) => j.addrs?.forEach((a) => runningAddrs.add(a)));
  const singleDone = (addr: string): JobView | null => {
    const m = s?.jobs.filter((j) => j.status === "done" && j.trashed > 0 && j.addrs?.length === 1 && j.addrs[0] === addr) ?? [];
    return m.reduce<JobView | null>((a, j) => (!a || j.id > a.id ? j : a), null);
  };

  for (const row of visibleRows()) {
    tbody.append(senderRow(row, runningAddrs.has(row.addr), singleDone(row.addr), undoable));
    const msgs = expanded.get(row.addr);
    if (msgs) tbody.append(detailRow(row, msgs));
  }

  // Finished single-sender deletes whose sender has left the inbox entirely: keep a ghost row so Undo is reachable.
  if (!query && undoable && undoable.addrs?.length === 1 && !rows.some((r) => r.addr === undoable.addrs![0])) {
    const addr = undoable.addrs[0];
    const tr = el("tr", { cls: "ghost" });
    tr.append(
      el("td"),
      el("td", {}, el("div", { cls: "sname", text: names.get(addr) ?? addr }), el("div", { cls: "saddr", text: addr })),
      el("td"),
      el("td"),
      el("td"),
      el("td", { cls: "c-act" }, el("span", { cls: "done-note", text: `Deleted ${nf.format(undoable.trashed)} · ` }), button("Undo", undo, { cls: "link" })),
      el("td"),
    );
    tbody.append(tr);
  }

  const empty = $("empty");
  empty.hidden = rows.length > 0 || tbody.children.length > 0;
  empty.textContent = query
    ? "No senders match your search."
    : status?.auth !== "ok"
      ? "Connect Gmail to see your senders."
      : status.sync.phase === "full"
        ? "Reading your inbox… senders will appear here."
        : "Nothing in your inbox.";

  const vis = visibleRows();
  const all = $<HTMLInputElement>("select-all");
  all.checked = vis.length > 0 && vis.every((r) => selected.has(r.addr));
  const chosen = rows.filter((r) => selected.has(r.addr));
  const bulk = $<HTMLButtonElement>("bulk");
  bulk.textContent = chosen.length ? bulkLabel(chosen) : "Delete marketing from selected senders";
  bulk.disabled = chosen.length === 0 || chosen.every((r) => r.marketing === 0);
}

function senderRow(row: SenderRow, deleting: boolean, doneJob: JobView | null, undoable: JobView | null): HTMLTableRowElement {
  const tr = el("tr", { cls: "sender" });
  tr.addEventListener("click", () => toggleExpand(row.addr));

  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = selected.has(row.addr);
  cb.setAttribute("aria-label", `Select ${row.name || row.addr}`);
  cb.addEventListener("click", (ev) => ev.stopPropagation());
  cb.addEventListener("change", () => {
    if (cb.checked) selected.add(row.addr);
    else selected.delete(row.addr);
    renderTable();
  });

  const del = el("td", { cls: "c-act" });
  if (deleting) del.append(el("span", { cls: "muted", text: "Deleting…" }));
  else {
    del.append(button(`Delete ${nf.format(row.marketing)}`, () => deleteSenders([row.addr]), { cls: "danger", disabled: row.marketing === 0 }));
    if (doneJob) {
      del.append(el("span", { cls: "done-note", text: `  Deleted ${nf.format(doneJob.trashed)} · ` }));
      if (undoable && undoable.id === doneJob.id) del.append(button("Undo", undo, { cls: "link" }));
    }
  }

  const ub = unsubscribeButton(row);
  const unsub = button(`${ub.icon} ${ub.label}`, () => unsubscribe(row), { title: ub.title, disabled: ub.disabled });

  tr.append(
    el("td", { cls: "c-check" }, cb),
    el("td", {}, el("div", { cls: "sname", text: row.name || row.addr }), el("div", { cls: "saddr", text: row.addr })),
    el("td", { cls: "num", text: nf.format(row.marketing) }),
    el("td", { cls: "num", text: nf.format(row.keep) }),
    el("td", { text: relativeDate(row.latest, Date.now()), title: new Date(row.latest).toLocaleString() }),
    del,
    el("td", { cls: "c-act" }, unsub),
  );
  return tr;
}

function detailRow(row: SenderRow, msgs: MsgView[]): HTMLTableRowElement {
  const tr = el("tr", { cls: "detail" });
  const td = el("td");
  td.colSpan = 7;
  const column = (title: string, list: MsgView[], moveLabel: string, to: "keep" | "marketing") => {
    const c = el("div", {}, el("h3", { text: `${title} (${nf.format(list.length)})` }));
    for (const m of list) {
      c.append(
        el(
          "div",
          { cls: "msg", title: m.reason },
          el("span", { cls: "subj", text: m.subject || "(no subject)" }),
          el("span", { cls: "when", text: relativeDate(m.date, Date.now()) }),
          button(moveLabel, () => override(m.id, to)),
        ),
      );
    }
    if (list.length === 0) c.append(el("div", { cls: "muted", text: "None" }));
    return c;
  };
  td.append(
    el(
      "div",
      { cls: "cols" },
      column("Marketing", msgs.filter((m) => m.verdict === "marketing"), "Move to Keep", "keep"),
      column("Keep", msgs.filter((m) => m.verdict !== "marketing"), "Move to Marketing", "marketing"),
    ),
  );
  tr.append(td);
  return tr;
}

// ---------- actions ----------

async function toggleExpand(addr: string): Promise<void> {
  if (expanded.has(addr)) expanded.delete(addr);
  else {
    await loadMessages(addr);
  }
  renderTable();
}

async function override(id: string, verdict: "keep" | "marketing"): Promise<void> {
  showError(null);
  const r = await api(`/api/messages/${encodeURIComponent(id)}/override`, "Moving that email", { verdict });
  if (r) await refreshNow();
  else renderTable();
}

async function deleteSenders(addrs: string[]): Promise<void> {
  await guard.run(`delete:${[...addrs].sort().join(",")}`, async () => {
    showError(null);
    const r = await api<{ jobId: number; count: number }>("/api/delete", "Deleting", { senders: addrs });
    if (r) {
      selected.clear();
      await refreshNow();
    }
  });
}

async function undo(): Promise<void> {
  await guard.run("undo", async () => {
    showError(null);
    const r = await api<{ jobId: number | null }>("/api/undo", "Undoing the last delete", {});
    if (r && r.jobId === null) showError("Nothing could be undone right now.");
    if (r) await refreshNow();
  });
}

async function retryJobs(): Promise<void> {
  showError(null);
  const r = await api("/api/jobs/resume", "Retrying the delete", {});
  if (r) await refreshNow();
}

function unsubscribe(row: SenderRow): Promise<void> {
  // Must open the window synchronously, inside the click, or browsers may block it as a popup.
  if (guard.busy(`unsub:${row.addr}`)) return Promise.resolve();
  const kind = row.unsubscribe.kind;
  const win = kind === "open" || kind === "mailto" ? window.open("", "_blank") : null;
  if (win) win.opener = null;
  return guard
    .run(`unsub:${row.addr}`, async () => {
      showError(null);
      const r = await api<{ kind: string; ok?: boolean; url?: string }>("/api/unsubscribe", "Unsubscribing", { sender: row.addr });
      if (!r) return win?.close();
      if (r.kind === "one-click") {
        if (!r.ok) showError(`${row.name || row.addr} didn't accept the unsubscribe request. Try again later.`);
      } else if (r.url && /^(https?:|mailto:)/i.test(r.url)) {
        if (win) win.location.href = r.url;
        else showLink("Your browser blocked the unsubscribe page. ", r.url);
      } else {
        win?.close();
        showError("That sender's unsubscribe link looked unsafe, so it wasn't opened.");
      }
      await refreshNow();
    })
    .then(() => undefined);
}

function showLink(text: string, url: string): void {
  showError(text);
  const a = el("a", { text: "Open unsubscribe page" });
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener";
  $("error").append(a);
}

// ---------- wiring ----------

$("refresh").addEventListener("click", async () => {
  showError(null);
  await api("/api/sync", "Refreshing", {});
  await refreshNow();
});
$("undo").addEventListener("click", undo);
const table = $("rows");
table.addEventListener("pointerenter", () => tableGate.hold("hover", true));
table.addEventListener("pointerleave", () => tableGate.hold("hover", false));
table.addEventListener("pointerdown", () => tableGate.hold("press", true));
window.addEventListener("pointerup", () => tableGate.hold("press", false));
window.addEventListener("pointercancel", () => tableGate.hold("press", false));
$("bulk").addEventListener("click", () => {
  const chosen = rows.filter((r) => selected.has(r.addr));
  if (chosen.length === 0) return;
  if (window.confirm(confirmText(chosen))) void deleteSenders(chosen.map((r) => r.addr));
});
$<HTMLInputElement>("select-all").addEventListener("change", (ev) => {
  const on = (ev.target as HTMLInputElement).checked;
  for (const r of visibleRows()) {
    if (on) selected.add(r.addr);
    else selected.delete(r.addr);
  }
  renderTable();
});
let searchTimer: number | undefined;
$<HTMLInputElement>("search").addEventListener("input", (ev) => {
  query = (ev.target as HTMLInputElement).value.trim();
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void loadSenders(), 200);
});

void tick();
