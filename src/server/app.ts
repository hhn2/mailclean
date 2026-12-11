import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { effectiveVerdict } from "../core/classify.ts";
import { groupBySender } from "../core/group.ts";
import { parseUnsubscribe } from "../core/headers.ts";
import type { Decision } from "../core/types.ts";
import { WrongAccountError, type GoogleAuth } from "./auth.ts";
import type { Deleter } from "./deleter.ts";
import type { ModelPass } from "./model.ts";
import type { Store } from "./store.ts";
import type { Syncer } from "./sync.ts";
import { oneClick } from "./unsubscribe.ts";

export interface AppDeps {
  store: Store;
  auth: Pick<GoogleAuth, "authUrl" | "finish" | "status" | "email">;
  syncer: Syncer;
  modelPass: ModelPass;
  deleter: Deleter;
  fetchImpl?: typeof fetch;
}

const REDIRECT_URI = "http://127.0.0.1:4747/oauth/callback";
const ALLOWED_HOSTS = new Set(["127.0.0.1:4747", "localhost:4747"]);

function log(what: string, e: unknown): void {
  console.error(`${what} failed:`, e instanceof Error ? e.message : e);
}

export function createApp(deps: AppDeps): Hono {
  const { store, auth, syncer, modelPass, deleter } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const app = new Hono();
  const pendingStates = new Set<string>();

  /** sync (one automatic retry), then model pass; every rejection is caught and logged. */
  function syncThenModel(): void {
    syncer
      .runWithRetry()
      .then(() => modelPass.run())
      .catch((e) => log("sync", e));
  }

  app.use("*", async (c, next) => {
    if (!ALLOWED_HOSTS.has(c.req.header("host") ?? "")) return c.text("Forbidden", 403);
    if (c.req.method === "POST" && c.req.path.startsWith("/api/")) {
      if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return c.text("Unsupported Media Type", 415);
      }
    }
    await next();
  });

  app.get("/api/status", (c) => {
    const jobs = deleter.jobs();
    const inbox = store.inboxMessages();
    const canUndo =
      !jobs.some((j) => j.status === "running" || j.status === "paused") &&
      jobs.some((j) => j.status === "done" && j.trashedIds.length > 0);
    return c.json({
      auth: auth.status(),
      email: auth.email(),
      sync: syncer.status(),
      model: modelPass.status(),
      jobs: jobs.map((j) => ({
        id: j.id,
        addrs: j.addrs,
        status: j.status,
        createdAt: j.createdAt,
        total: j.ids.length,
        trashed: j.trashedIds.length,
        lastError: deleter.lastError(j.id),
      })),
      canUndo,
      totals: { inbox: inbox.length, marketing: inbox.filter((m) => effectiveVerdict(m) === "marketing").length },
    });
  });

  app.get("/api/senders", (c) => {
    const q = (c.req.query("q") ?? "").toLowerCase();
    const rows = groupBySender(store.inboxMessages(), store.unsubscribedMap());
    return c.json(q ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.addr.includes(q)) : rows);
  });

  app.get("/api/senders/:addr/messages", (c) => {
    const addr = c.req.param("addr").toLowerCase(); // Hono already decoded it
    return c.json(
      store.messagesFor(addr).map((m) => ({
        id: m.id,
        subject: m.subject,
        date: m.date,
        verdict: effectiveVerdict(m),
        reason: m.rule.reason,
        overridden: m.override !== null,
      })),
    );
  });

  app.post("/api/messages/:id/override", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, any> | null;
    const v = body?.verdict;
    if (v !== "marketing" && v !== "keep" && v !== null) return c.json({ error: "bad verdict" }, 400);
    if (!store.setOverride(c.req.param("id"), v as Decision | null)) return c.json({ error: "unknown message" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/sync", (c) => {
    syncThenModel();
    return c.json({ started: true }, 202);
  });

  app.post("/api/jobs/resume", (c) => {
    deleter.resumePending();
    return c.json({ resumed: true }, 202);
  });

  app.post("/api/delete", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, any> | null;
    const senders = body?.senders;
    if (!Array.isArray(senders) || senders.length === 0 || !senders.every((s) => typeof s === "string")) {
      return c.json({ error: "senders must be a non-empty array of strings" }, 400);
    }
    const jobId = deleter.start(senders.map((s: string) => s.toLowerCase()));
    return c.json({ jobId, count: store.job(jobId)?.ids.length ?? 0 });
  });

  app.post("/api/undo", async (c) => c.json({ jobId: await deleter.undoLast() }));

  app.post("/api/unsubscribe", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, any> | null;
    const sender = typeof body?.sender === "string" ? body.sender.toLowerCase() : "";
    const row = groupBySender(store.inboxMessages(), store.unsubscribedMap()).find((r) => r.addr === sender);
    const opt = row?.unsubscribe ?? { kind: "none" as const };
    if (opt.kind === "none") return c.json({ error: "no unsubscribe option" }, 400);
    if (opt.kind === "one-click") {
      const r = await oneClick(opt.url, fetchImpl);
      if (r.ok) store.markUnsubscribed(sender, Date.now());
      return c.json({ kind: "one-click", ok: r.ok });
    }
    store.markUnsubscribed(sender, Date.now());
    return c.json({ kind: opt.kind, url: opt.url });
  });

  app.get("/oauth/start", (c) => {
    const state = randomBytes(24).toString("hex");
    pendingStates.add(state);
    const url = new URL(auth.authUrl(REDIRECT_URI));
    url.searchParams.set("state", state);
    return c.redirect(url.toString());
  });

  app.get("/oauth/callback", async (c) => {
    const state = c.req.query("state");
    if (!state || !pendingStates.delete(state)) return c.text("Invalid state", 400);
    const code = c.req.query("code");
    if (!code) return c.text("Missing code", 400);
    try {
      await auth.finish(code, REDIRECT_URI);
    } catch (e) {
      if (e instanceof WrongAccountError) return c.text(e.message, 409);
      log("sign-in", e);
      return c.text("Sign-in failed", 500);
    }
    deleter.resumePending();
    syncThenModel();
    return c.redirect("/");
  });

  app.use("/*", serveStatic({ root: "./public" }));
  app.get("/", serveStatic({ path: "./public/index.html" }));
  return app;
}
