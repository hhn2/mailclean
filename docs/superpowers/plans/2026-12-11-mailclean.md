# MailClean Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local Mac page that groups the Gmail inbox by sender, splits each sender's mail into Marketing and Keep, trashes only marketing (one sender or several ticked senders, undoable), and unsubscribes.

**Architecture:** A Node 24 server (run directly as TypeScript, no build) listens on `127.0.0.1:4747`. It owns OAuth, Gmail calls, SQLite (built-in `node:sqlite`), the Ollama pass, delete jobs and unsubscribe POSTs. A plain TypeScript page, bundled by esbuild, calls its JSON API. All decision logic lives in `src/core/` as pure functions. Server modules depend on a `MailProvider` interface, so everything except `gmail.ts` is tested against a fake.

**Tech Stack:** Node 24 (native type stripping), TypeScript, vitest, esbuild, `hono` + `@hono/node-server`, `google-auth-library`, `node:sqlite`, Ollama HTTP API.

**Spec:** `docs/superpowers/specs/2026-12-11-mailclean-design.md`

## Global Constraints

- Project root `~/Documents/mailclean`, a new git repo. Tests are colocated as `src/**/*.test.ts` (same as the owner's autofill project). Package scripts: `start`, `build:web`, `test`, `typecheck`.
- TypeScript must be erasable-only, so Node can run it directly. `tsconfig`: `erasableSyntaxOnly`, `allowImportingTsExtensions`, `verbatimModuleSyntax`, `noEmit`, `strict`. Imports use `.ts` extensions. No enums and no constructor parameter properties.
- Server binds `127.0.0.1` only, port 4747.
- Data dir: `~/Library/Application Support/MailClean/` holds `mailclean.db` and `tokens.json`. `tokens.json` is written with mode `0600`. Tests pass a temp dir or `:memory:` instead.
- Secrets: `config.local.json` (git-ignored) holds `{ "clientId", "clientSecret", "ollamaModel"? }`. `config.example.json` is committed. Nothing personal is committed.
- Gmail scope: `https://www.googleapis.com/auth/gmail.modify` only. No send scope. Message bodies are never fetched (`format=metadata` only).
- Mail in scope: label `INBOX`, read or unread.
- Deletes only ever move mail to Trash. Nothing is permanently deleted.
- Nothing with a verdict other than `marketing` is ever trashed. `unsure` is treated as Keep everywhere.
- The app makes no network request to a sender except the RFC 8058 one-click POST, made only when the owner clicks Unsubscribe.
- Default Ollama model `qwen2.5:7b` at `http://127.0.0.1:11434`. `config.local.json` `ollamaModel` overrides it.

## Review Focus

1. **Sign-in expires mid-sync or mid-delete** (7-day testing tokens). Expected: the work pauses, the page shows "Sign in again", and after sign-in it resumes where it stopped, with nothing done twice and nothing lost. Tests: Task 5 `pauses on NeedsSignInError and resumes`, Task 7 `job pauses and resumes after sign-in`.
2. **The server is killed during the first full sync or a bulk delete.** Expected: restarting continues from the last saved page or chunk. Tests: Task 5 `resumes from saved page token`, Task 7 `resumePending finishes an interrupted job`.
3. **New mail from a sender arrives after the Delete click, or the owner flips an email to Keep while a bulk job runs.** Expected: only the marketing ids captured at click time are trashed, minus any flipped to Keep before their chunk ran. Test: Task 7 `snapshot excludes later mail and honors late overrides`.
4. **An email vanished elsewhere** (deleted on phone) before the app trashes or untrashes it. Expected: it's skipped and the job still completes. Tests: Task 4 live check plus Task 7 `missing ids do not fail the job`.
5. **Odd headers:** RFC 2047-encoded names, `From` without angle brackets, several URLs in `List-Unsubscribe`, `http:` links, garbage values. Expected: parse safely, never crash a sync, never POST to non-https. Test: Task 2 table.

---

### Task 1: Project setup and rule classifier

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (`node_modules`, `config.local.json`, `public/app.js`), `config.example.json`
- Create: `src/core/types.ts`, `src/core/classify.ts`
- Test: `src/core/classify.test.ts`

**Interfaces:**
- Produces (`src/core/types.ts`):
  ```ts
  export type Verdict = "marketing" | "keep" | "unsure";
  export type Decision = "marketing" | "keep";
  export interface MessageMeta {
    id: string; threadId: string;
    fromName: string; fromAddr: string;   // fromAddr lower-cased
    subject: string; date: number;        // epoch ms
    unread: boolean; labels: string[];
    listUnsubscribe: string | null; listUnsubscribePost: string | null;
  }
  export interface RuleResult { verdict: Verdict; reason: string }
  export interface StoredMessage extends MessageMeta {
    rule: RuleResult; modelVerdict: Decision | null; override: Decision | null;
  }
  ```
- Produces (`src/core/classify.ts`): `classifyByRules(m: MessageMeta): RuleResult` and `effectiveVerdict(m: StoredMessage): Verdict` (override ?? (rule is unsure ? modelVerdict ?? "unsure" : rule.verdict)).

- [ ] **Step 1: Scaffold.** Run `git init` and `npm init`. Install dev deps `typescript vitest esbuild @types/node` and deps `hono @hono/node-server google-auth-library`. Set `"type": "module"`. Add the scripts from Global Constraints: `start` = `node src/server/main.ts`, `build:web` = `esbuild src/web/app.ts --bundle --outfile=public/app.js`, `test` = `vitest run`, `typecheck` = `tsc --noEmit`.
- [ ] **Step 2: Write the failing tests** in `classify.test.ts`, as a table of `[description, partial MessageMeta, expected verdict]` built with a `msg()` helper that fills defaults (no labels, no headers):
  - `STARRED` + `CATEGORY_PROMOTIONS` + List-Unsubscribe → `keep`
  - subject "Your order has shipped — plus 20% off your next" + promotions + unsub → `keep`
  - subject "Your exclusive order offer!" + promotions + unsub → `keep` (documents that the word "order" wins; leaning to keep is intended)
  - one test per transactional subject word from the spec list (order, receipt, invoice, shipped, shipping, delivered, delivery, tracking, confirmation, reservation, booking, payment, refund, return, password, verification code, security alert, statement, ticket, appointment) → `keep`
  - from `orders@oldnavy.com` / `billing@` / `auto-confirm@amazon.com` / `security@` with promotions + unsub → `keep`
  - from `registrar@university.edu` and `x@cs.school.edu` with promotions + unsub → `keep`
  - promotions + unsub, subject "New arrivals are here" → `marketing`
  - unsub only + sender `news@brand.com` → `marketing`
  - promotions only, subject "Hi there" → `unsure`
  - promotions + unsub + `IMPORTANT`, plain subject → `marketing`; promotions + `IMPORTANT` → `unsure`
  - no signals, subject "Lunch tomorrow?" → `keep`
  - subject "40% off everything" from `deals@x.com`, no labels or headers → `unsure` (medium signals only, no strong)
  - every result has a non-empty `reason` naming the signals, e.g. contains "Promotions tab" and "unsubscribe header"
  - `effectiveVerdict`: override beats all; unsure + modelVerdict uses model; unsure + null model → `unsure`; non-unsure rule ignores model
- [ ] **Step 3: Run** `npx vitest run src/core/classify.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Implement `classify.ts`.** Hard keeps are checked first and match whole words, case-insensitive, allowing a trailing "s". Scoring: strong = 2 (`CATEGORY_PROMOTIONS`, List-Unsubscribe present); medium = 1 (local-part in news, newsletter, marketing, promo, deals, offers, hello, info, email; subject has `%`, off, sale, deal, new arrivals, limited time, exclusive, last chance, free shipping); `IMPORTANT` = −1. Decision: `marketing` if there is at least one strong signal and score ≥ 3. `keep` if there are no marketing signals at all. Otherwise `unsure`. The word lists are exported constants so they can be tuned in one place.
- [ ] **Step 5: Run** `npx vitest run && npx tsc --noEmit`. Expected: all pass, no type errors.
- [ ] **Step 6: Commit** `feat: project setup and rule classifier`.

### Task 2: Header parsing (From, List-Unsubscribe)

**Files:**
- Create: `src/core/headers.ts`
- Test: `src/core/headers.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function parseFrom(raw: string): { name: string; addr: string }  // addr lower-cased; name decoded from RFC 2047, falls back to addr
  export type UnsubscribeOption =
    | { kind: "one-click"; url: string }   // https URL + List-Unsubscribe-Post contains "List-Unsubscribe=One-Click"
    | { kind: "open"; url: string }        // http(s) URL, no one-click
    | { kind: "mailto"; url: string }
    | { kind: "none" };
  export function parseUnsubscribe(listUnsub: string | null, listUnsubPost: string | null): UnsubscribeOption
  ```

- [ ] **Step 1: Write failing table tests.**
  - `parseFrom`: `"Old Navy <News@OldNavy.com>"` gives `{name:"Old Navy", addr:"news@oldnavy.com"}`. `"news@x.com"` gives name `"news@x.com"`. `"=?UTF-8?B?7ZWc6rWt?= <a@b.com>"` gives name `"한국"`. `"\"Doe, Jane\" <j@d.com>"` gives name `Doe, Jane`. Garbage `"<<>>"` gives an empty addr without throwing.
  - `parseUnsubscribe`: `<mailto:u@x.com>, <https://x.com/u?id=1>` + post `List-Unsubscribe=One-Click` gives one-click with the https URL. The same without post gives `open`. `<http://x.com/u>` + one-click post gives `open` (never POST to http). Mailto only gives `mailto`. `null` or `"garbage"` gives `none`. Whitespace and newlines inside the header are tolerated.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** For RFC 2047, decode both B and Q encodings with `TextDecoder` by charset, and fall back to the raw text when the charset is unknown.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: parse From and List-Unsubscribe headers`.

### Task 3: Store and sender grouping

**Files:**
- Create: `src/core/group.ts`, `src/server/store.ts`
- Test: `src/core/group.test.ts`, `src/server/store.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `classifyByRules`, `effectiveVerdict`; Task 2 `parseUnsubscribe`, `UnsubscribeOption`.
- Produces (`group.ts`):
  ```ts
  export interface SenderRow {
    addr: string; name: string;            // name from the most recent message
    total: number; marketing: number; keep: number;   // keep counts keep + unsure
    latest: number; unsubscribedAt: number | null;
    unsubscribe: UnsubscribeOption;        // from the most recent message whose header parses to non-none
  }
  export function groupBySender(msgs: StoredMessage[], unsubscribed: Map<string, number>): SenderRow[]  // sorted marketing desc, then total desc
  ```
- Produces (`store.ts`), `class Store` over `node:sqlite` `DatabaseSync`:
  ```ts
  constructor(path: string)                         // ":memory:" in tests; creates schema
  upsertMessages(ms: MessageMeta[]): void           // computes rule via classifyByRules; keeps existing override/modelVerdict; sets inInbox=1
  setInInbox(ids: string[], inInbox: boolean): void
  inboxMessages(): StoredMessage[]
  messagesFor(addr: string): StoredMessage[]        // inbox only, newest first
  marketingIdsFor(addrs: string[]): string[]        // inbox only, effectiveVerdict === "marketing"
  isMarketing(id: string): boolean
  setOverride(id: string, v: Decision | null): void
  pendingModel(limit: number): StoredMessage[]      // inbox, rule unsure, modelVerdict null
  setModelVerdicts(v: Map<string, Decision>): void
  markStale(): void; removeStale(): void            // for full resync: stale until re-upserted
  markUnsubscribed(addr: string, at: number): void; unsubscribedMap(): Map<string, number>
  getKV(key: string): string | null; setKV(key: string, value: string | null): void
  // delete jobs (Task 7 uses these)
  createJob(addrs: string[], ids: string[]): number
  job(id: number): Job | null; jobs(): Job[]
  markTrashed(jobId: number, ids: string[]): void
  setJobStatus(jobId: number, s: JobStatus): void
  ```
  ```ts
  export type JobStatus = "running" | "paused" | "done" | "undone";
  export interface Job { id: number; addrs: string[]; ids: string[]; trashedIds: string[]; status: JobStatus; createdAt: number }
  ```

- [ ] **Step 1: Write failing tests.**
  - `group.test.ts`: two messages from one address with different names gives one row named after the newer one. Counts: marketing 2, unsure 1 + keep 1 gives `keep: 2`. Sort order. `unsubscribe` taken from the newest message that has a header even if the newest overall has none. `unsubscribedAt` comes from the map.
  - `store.test.ts`: upsert then `inboxMessages` round-trips every field. Re-upserting keeps `override` and `modelVerdict`. `marketingIdsFor` honors override (marketing→keep excluded, keep→marketing included) and excludes messages with `inInbox=false`. `pendingModel` returns only unsure with no model verdict. `markStale`/`removeStale` deletes only messages not re-upserted, keeping overrides on survivors. Job round-trip: `createJob` → `markTrashed` twice → `job()` has union of trashed ids. KV null clears.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Tables: `messages` (labels as JSON text; columns for `rule_verdict`, `rule_reason`, `model_verdict`, `override`, `in_inbox`, `stale`; index on `from_addr`), `unsubscribed`, `kv`, `jobs` (ids and trashed_ids as JSON text). Wrap multi-row writes in a transaction.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: sqlite store and sender grouping`.

### Task 4: Gmail provider and sign-in

**Files:**
- Create: `src/server/provider.ts`, `src/server/auth.ts`, `src/server/gmail.ts`, `src/server/config.ts`
- Test: `src/server/gmail.test.ts`

**Interfaces:**
- Produces (`provider.ts`), the seam a future Outlook provider will also implement:
  ```ts
  export class NeedsSignInError extends Error {}
  export interface MailProvider {
    currentHistoryId(): Promise<string>;
    listInboxIds(pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;   // 500 per page
    getMeta(ids: string[]): Promise<MessageMeta[]>;          // silently omits ids that 404
    changesSince(historyId: string): Promise<{ added: string[]; removed: string[]; historyId: string } | "expired">;
    trash(ids: string[]): Promise<void>;                     // ignores ids that no longer exist
    untrash(ids: string[]): Promise<void>;                   // restores to INBOX; ignores missing
  }
  ```
- Produces (`config.ts`): `loadConfig(): { clientId: string; clientSecret: string; ollamaModel: string; dataDir: string }`. It throws a readable message naming `config.local.json` if that file is missing.
- Produces (`auth.ts`): `class GoogleAuth { constructor(cfg, tokensPath: string); authUrl(redirectUri: string): string; finish(code: string, redirectUri: string): Promise<void>; status(): "signed_out" | "ok" | "needs_signin"; email(): string | null; client(): OAuth2Client }`. Tokens are saved with mode 0600 and refreshed tokens are re-saved. An `invalid_grant` error sets status `needs_signin`.
- Produces (`gmail.ts`): `class GmailProvider implements MailProvider { constructor(auth: GoogleAuth, fetchImpl = fetch) }`. It calls the REST API via `fetch` with the auth client's access token. 401 or `invalid_grant` throws `NeedsSignInError`. 429 and 403 `rateLimitExceeded` retry with exponential backoff (max 5 tries). `getMeta` runs `messages.get?format=metadata&metadataHeaders=From,Subject,List-Unsubscribe,List-Unsubscribe-Post` with a concurrency pool of 20. `changesSince` uses `history.list` with `labelId=INBOX` and returns `"expired"` on 404. `trash`/`untrash` use `messages.batchModify` in chunks of 1000 (`addLabelIds:["TRASH"]`, and for untrash `removeLabelIds:["TRASH"], addLabelIds:["INBOX"]`).

- [ ] **Step 1: Write failing tests** with a stub `fetchImpl`. Use canned Gmail JSON for `messages.get` (an encoded From, a missing Subject, both unsubscribe headers) and check `getMeta` maps it to `MessageMeta`, with `date` from `internalDate`. A 404 for one id is omitted. A 429 then 200 is retried and succeeds. A 401 rejects with `NeedsSignInError`. A history 404 gives `"expired"`. History with `messagesAdded`/`labelsAdded INBOX` → `added`, and `labelsRemoved INBOX`/`messagesDeleted` → `removed`. `trash` of 2,500 ids makes 3 batchModify calls with the right body.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `provider.ts`, `config.ts`, `auth.ts`, `gmail.ts`.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Live check (needs the owner).** The owner creates the Google Cloud OAuth client (Desktop app type), adds themselves as a test user, and fills in `config.local.json`. Run a throwaway script `scripts/live-check.ts` (committed, documented as manual) that signs in via a printed URL, lists one page, fetches 5 metas, trashes then untrashes one marketing message the owner picks by id, and prints each result.
  - Expected: the message shows in Gmail Trash, then back in the Inbox.
  - If `batchModify` rejects `TRASH`, switch `trash`/`untrash` to per-id `messages.trash`/`untrash` through the same pool, and treat 404 as success. Re-run the Step 1 tests, updated to match.
- [ ] **Step 6: Commit** `feat: gmail provider and google sign-in`.

### Task 5: Sync engine

**Files:**
- Create: `src/server/sync.ts`, `src/server/fake-provider.ts` (test helper; in-memory mailbox implementing `MailProvider`, with hooks to throw on the Nth call)
- Test: `src/server/sync.test.ts`

**Interfaces:**
- Consumes: `MailProvider`, `NeedsSignInError`, `Store`.
- Produces:
  ```ts
  export interface SyncStatus { phase: "idle" | "full" | "incremental" | "paused"; fetched: number; error: string | null }
  export class Syncer {
    constructor(provider: MailProvider, store: Store);
    run(): Promise<void>;     // full if no kv "historyId", else incremental; one run at a time (second call returns the same promise)
    status(): SyncStatus;
    onProgress?: () => void;
  }
  ```
  KV keys: `historyId`, `fullSync.pageToken`, `fullSync.startHistoryId`, `fullSync.active`.

- [ ] **Step 1: Write failing tests** against `FakeProvider`:
  - `full sync stores every inbox message`: 1,200 messages, 3 pages; afterwards `store.inboxMessages().length === 1200` and kv `historyId` is set.
  - `resumes from saved page token`: the fake throws a plain Error on page 2. `run()` rejects and the status error is set. A new `Syncer` resumes and does not re-list page 1 (assert listInboxIds call args).
  - `pauses on NeedsSignInError and resumes`: same as above, with phase `paused`.
  - `incremental applies added and removed`.
  - `expired history triggers full resync keeping overrides`: set an override, make `changesSince` return `"expired"`. Afterwards a message deleted upstream is gone and the override on a survivor remains.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** For a full sync: on first start, record `startHistoryId = currentHistoryId()` before listing, then call `markStale`. Per page: `getMeta` → `upsertMessages` → save `nextPageToken`. At the end: `removeStale`, set `historyId = startHistoryId`, clear the `fullSync.*` keys. Incremental: `getMeta(added)` → upsert; `setInInbox(removed, false)`.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: resumable gmail sync`.

### Task 6: Local model pass

**Files:**
- Create: `src/server/model.ts`
- Test: `src/server/model.test.ts`

**Interfaces:**
- Consumes: `Store.pendingModel`, `Store.setModelVerdicts`.
- Produces:
  ```ts
  export class OllamaClassifier {
    constructor(model: string, baseUrl = "http://127.0.0.1:11434", fetchImpl = fetch);
    available(): Promise<boolean>;                       // GET /api/tags and the model is listed
    classify(items: { id: string; from: string; subject: string }[]): Promise<Map<string, Decision>>;
  }
  export interface ModelStatus { state: "off" | "running" | "idle"; remaining: number }
  export class ModelPass { constructor(store: Store, clf: OllamaClassifier); run(): Promise<void>; status(): ModelStatus }   // batches of 25 until pendingModel is empty
  ```

- [ ] **Step 1: Write failing tests** with a stub fetch:
  - `classify` posts to `/api/chat` with `stream:false` and a JSON-schema `format` of `{ results: [{ id, verdict: "marketing"|"keep" }] }`, and maps the answer.
  - Malformed JSON gives an empty map and no throw.
  - Unknown ids and invalid verdicts are dropped.
  - `ModelPass.run` with 60 pending makes 3 calls and stores verdicts.
  - Unavailable gives state `off`, 0 calls, and the messages stay unsure.
  - A batch whose items all come back unanswered is not retried forever: `run` stops after a pass that makes no progress.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The system prompt says: you are sorting a person's email; "marketing" means promotional or newsletter mail they didn't need; "keep" means receipts, orders, shipping, accounts, security, school, personal; when unsure answer keep. Send only sender name, sender address and subject.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: local ollama pass for unsure emails`.

### Task 7: Delete jobs and undo

**Files:**
- Create: `src/server/deleter.ts`
- Test: `src/server/deleter.test.ts`

**Interfaces:**
- Consumes: `Store` job methods, `marketingIdsFor`, `isMarketing`, `setInInbox`; `MailProvider.trash/untrash`; `NeedsSignInError`.
- Produces:
  ```ts
  export class Deleter {
    constructor(provider: MailProvider, store: Store, chunk = 500);
    start(addrs: string[]): number;          // snapshots marketingIdsFor(addrs) now; returns job id; runs in background
    resumePending(): void;                   // restarts jobs in running/paused
    undoLast(): Promise<number | null>;      // newest "done" job → untrash trashedIds, setInInbox(true), status "undone"; returns job id or null
    jobs(): Job[];
    onProgress?: () => void;
  }
  ```

- [ ] **Step 1: Write failing tests** (FakeProvider):
  - `trashes only marketing of chosen senders`: after the job finishes, the fake's trash holds exactly those ids, and the store has them `inInbox=false`.
  - `snapshot excludes later mail and honors late overrides`: start a job with chunk 2 and a fake whose `trash` awaits a gate. Upsert a new marketing message from that sender and override a not-yet-trashed id to `keep`, then release. Neither is trashed. Each chunk filters the snapshot by `isMarketing` before trashing.
  - `missing ids do not fail the job`: status reaches `done`.
  - `job pauses and resumes after sign-in`: trash throws `NeedsSignInError` on chunk 2, so status is `paused`. `resumePending()` finishes it without re-trashing chunk 1.
  - `resumePending finishes an interrupted job`: a job row in `running` with half its ids trashed, given to a new Deleter.
  - `undoLast` restores the newest done job only. A second call undoes the one before. With nothing left it returns `null`. A running job is never undone.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Jobs run one at a time in a FIFO queue.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: delete jobs with undo`.

### Task 8: HTTP API and unsubscribe

**Files:**
- Create: `src/server/app.ts`, `src/server/unsubscribe.ts`, `src/server/main.ts`
- Test: `src/server/app.test.ts`, `src/server/unsubscribe.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces (`unsubscribe.ts`): `oneClick(url: string, fetchImpl = fetch): Promise<{ ok: boolean; status: number }>`. It POSTs body `List-Unsubscribe=One-Click` with `Content-Type: application/x-www-form-urlencoded`, `redirect: "manual"` and a 10 s timeout, and refuses non-https. Any 2xx is ok.
- Produces (`app.ts`): `createApp(deps: { store, auth, syncer, modelPass, deleter, fetchImpl? }): Hono`. Routes:
  | Route | Result |
  |---|---|
  | `GET /api/status` | `{ auth: "signed_out"\|"ok"\|"needs_signin", email, sync: SyncStatus, model: ModelStatus, jobs: Job[] (without ids arrays, with counts), canUndo: boolean, totals: { inbox, marketing } }` |
  | `GET /api/senders?q=` | `SenderRow[]`, filtered by case-insensitive substring of name or addr |
  | `GET /api/senders/:addr/messages` | `{ id, subject, date, verdict: Verdict, reason, overridden: boolean }[]` |
  | `POST /api/messages/:id/override` | body `{ verdict: "marketing"\|"keep"\|null }` |
  | `POST /api/sync` | starts `syncer.run()` and then `modelPass.run()`, returns 202 |
  | `POST /api/delete` | body `{ senders: string[] }` (1+), returns `{ jobId, count }` |
  | `POST /api/undo` | returns `{ jobId \| null }` |
  | `POST /api/unsubscribe` | body `{ sender }`. one-click: POST it, then on ok `markUnsubscribed` and return `{ kind, ok }`. open/mailto: `markUnsubscribed` and return `{ kind, url }` for the page to open. none: 400 |
  | `GET /oauth/start` | redirects to Google with redirect URI `http://127.0.0.1:4747/oauth/callback` |
  | `GET /oauth/callback` | finishes sign-in, resumes paused delete jobs, starts sync, redirects to `/` |
  | `GET /` and static | serves `public/` |
- Guard middleware: reject any request whose `Host` isn't `127.0.0.1:4747` or `localhost:4747` (403). `POST /api/*` requires `Content-Type: application/json` (415). This blocks other websites from triggering deletes.
- `main.ts`: loads config, opens the store in the data dir (creating it), wires the deps, calls `deleter.resumePending()`, and if signed in starts sync and then the model pass. It listens on `127.0.0.1:4747` and prints `MailClean running at http://127.0.0.1:4747`.

- [ ] **Step 1: Write failing tests.**
  - `unsubscribe.test.ts`: exact request shape. An http URL is refused without fetching. A redirect counts as not ok. A timeout gives `ok:false`.
  - `app.test.ts` uses `app.request()` with a real `:memory:` Store, a FakeProvider-backed Syncer/Deleter and a stub auth:
    - status shape;
    - `q` filtering;
    - override round-trip changes sender counts;
    - delete returns the count of marketing only;
    - unsubscribe one-click marks the sender and calls fetch once;
    - unsubscribe for a `none` sender gives 400;
    - wrong Host gives 403;
    - a form-encoded POST gives 415.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: local http api and one-click unsubscribe`.

### Task 9: The page

**Files:**
- Create: `public/index.html`, `public/style.css`, `src/web/app.ts`, `src/web/view.ts` (pure render helpers)
- Test: `src/web/view.test.ts`

**Interfaces:**
- Consumes: the Task 8 routes and shapes.
- Produces (`view.ts`), pure and string- or data-returning so it can be tested without a browser: `bulkLabel(selected: SenderRow[]): string` → `"Delete marketing from 14 selected senders (3,912 emails)"`; `unsubscribeButton(row: SenderRow): { label: string; icon: "⚡" | "↗" | "✉"; disabled: boolean; title: string }` (none → disabled, title `"This sender doesn't offer unsubscribe"`; unsubscribedAt → label `Unsubscribed (Dec 11)`); `relativeDate(ms: number, now: number): string` ("today", "2 days ago", "1 week ago"…); `confirmText(selected: SenderRow[]): string` (lists sender names, at most 10, then "and N more").

Layout per the spec mockup:
- Header: Gmail status / Connect / Sign in again, inbox and marketing totals, Refresh, and Undo last delete (disabled when `!canUndo`).
- Search box and bulk button, with a sync progress bar and model status line ("Sorting 412 unclear emails…" / "Local AI off: unclear emails kept").
- Table: checkbox, sender, Marketing, Keep, Latest, a "Delete N" button (no confirm, disabled at 0) and Unsubscribe.
- "Select all visible" checkbox.
- Clicking a row expands Marketing and Keep lists with subject, date and a reason tooltip, plus a per-email Move to Keep / Move to Marketing toggle.
- Running jobs show a progress line. A finished row shows "Deleted 790 · Undo".
- Poll `/api/status` every 1 s while sync, model or a job is active, otherwise every 15 s. Refetch senders when counts change.
- Bulk delete uses `confirm(confirmText(...))`. Open/mailto unsubscribe uses `window.open(url, "_blank", "noopener")`.
- Escape all email text: build the DOM with `textContent`, never `innerHTML`, for subjects and names.

- [ ] **Step 1: Write failing tests** for the four helpers with the exact strings above, including thousands separators and the "and N more" cutoff.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `view.ts`, then `app.ts`, `index.html` and `style.css` (clean, system font, readable table, sticky header).
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit && npm run build:web`. Expected: PASS, and `public/app.js` is built.
- [ ] **Step 5: Manual check** with `npm start` against the real account, in a browser.
  - Connect and watch the first sync fill the table.
  - Expand Old Navy (or the biggest sender) and confirm receipts are under Keep.
  - Delete one sender, then Undo, and check Gmail Trash both times.
  - Tick 3 senders and run a bulk delete, then Undo.
  - One-click unsubscribe one sender.
  - Stop and restart the server mid-sync.
  - Record anything misclassified as new fixtures in `classify.test.ts`.
- [ ] **Step 6: Commit** `feat: mailclean page`.

### Task 10: README and setup guide

**Files:**
- Create: `README.md`, `LICENSE` (MIT, matching the owner's other projects)

- [ ] **Step 1: Write the README.** Pitch it at a non-expert and cover:
  - what the app does and doesn't do, including that deletes go to Trash and the data stays local;
  - step-by-step Google Cloud setup: create a project, enable the Gmail API, set up the OAuth consent screen (External, Testing), add yourself as a test user, create an OAuth client of type Desktop app, and copy it into `config.local.json`;
  - the 7-day re-sign-in note;
  - installing Ollama (`brew install ollama`, `ollama serve`, `ollama pull qwen2.5:7b`) and the fact that the app works without it;
  - `npm install && npm run build:web && npm start`;
  - where the data lives and how to reset it (delete the data dir);
  - the project layout.
- [ ] **Step 2: Verify** with `git status --ignored`: `config.local.json` is ignored, and `git grep -il "gmail.com"` lists no file containing a real address or client secret (README examples use `you@gmail.com`).
- [ ] **Step 3: Commit** `docs: readme and setup guide`.
