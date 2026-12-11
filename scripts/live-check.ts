// MANUAL live check (not run in CI). Usage:
//   node scripts/live-check.ts <marketing-message-id-to-trash-then-restore>
// Requires config.local.json. Prints a sign-in URL; a temporary listener on
// 127.0.0.1:4747/oauth/callback receives the code.
import { createServer } from "node:http";
import { join } from "node:path";
import { GoogleAuth } from "../src/server/auth.ts";
import { loadConfig } from "../src/server/config.ts";
import { GmailProvider } from "../src/server/gmail.ts";

const trashId = process.argv[2];
const cfg = loadConfig();
const redirect = "http://127.0.0.1:4747/oauth/callback";
const auth = new GoogleAuth(cfg, join(cfg.dataDir, "tokens.json"));

if (auth.status() !== "ok") {
  console.log("Open this URL to sign in:\n" + auth.authUrl(redirect));
  const code = await new Promise<string>((resolve, reject) => {
    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1:4747");
      if (u.pathname !== "/oauth/callback") {
        res.writeHead(404).end();
        return;
      }
      const c = u.searchParams.get("code");
      res.end(c ? "Signed in. You can close this tab." : "Missing code");
      srv.close();
      c ? resolve(c) : reject(new Error(u.searchParams.get("error") ?? "no code"));
    });
    srv.listen(4747, "127.0.0.1");
  });
  await auth.finish(code, redirect);
}
console.log("signed in as", auth.email());

const gmail = new GmailProvider(auth);
console.log("historyId:", await gmail.currentHistoryId());
const page = await gmail.listInboxIds();
console.log("page ids:", page.ids.length, "next:", page.nextPageToken ?? "none");
const metas = await gmail.getMeta(page.ids.slice(0, 5));
for (const m of metas) console.log(m.id, m.fromAddr, "|", m.subject, "| unsub:", m.listUnsubscribe ?? "-");
if (trashId) {
  await gmail.trash([trashId]);
  console.log("trashed", trashId, "- check Gmail Trash; restoring in 10s");
  await new Promise((r) => setTimeout(r, 10_000));
  await gmail.untrash([trashId]);
  console.log("restored", trashId, "- check Inbox");
} else {
  console.log("no id given; skipped trash/untrash");
}
