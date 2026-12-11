import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { GoogleAuth } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { Deleter } from "./deleter.ts";
import { GmailProvider } from "./gmail.ts";
import { ModelPass, OllamaClassifier } from "./model.ts";
import { Store } from "./store.ts";
import { Syncer } from "./sync.ts";

const cfg = loadConfig();
mkdirSync(cfg.dataDir, { recursive: true });
const store = new Store(join(cfg.dataDir, "mailclean.db"));
const auth = new GoogleAuth(cfg, join(cfg.dataDir, "tokens.json"));
const provider = new GmailProvider(auth);
const syncer = new Syncer(provider, store);
const modelPass = new ModelPass(store, new OllamaClassifier(cfg.ollamaModel));
const deleter = new Deleter(provider, store);

const app = createApp({ store, auth, syncer, modelPass, deleter });

deleter.resumePending();
if (auth.status() === "ok") {
  syncer
    .runWithRetry()
    .then(() => modelPass.run())
    .catch((e) => console.error("startup sync failed:", e instanceof Error ? e.message : e));
}

serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 4747 }, () => {
  console.log("MailClean running at http://127.0.0.1:4747");
});
