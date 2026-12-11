# MailClean — design

Date: 2026-12-11
Status: approved 2026-12-11

## Why

The owner's personal Gmail holds about 15,000 unread emails, mostly marketing and noise. They want to clear it fast, the way SwipeClean (their iPhone photo cleaner) clears a camera roll: few clicks, big batches, safe to undo. They also want to stop the flow at the source by unsubscribing.

The key nuance: within one sender (e.g. Old Navy) they want to **keep** relevant mail, such as receipts, order confirmations and shipping updates, and delete **only the marketing**.

They also have a school Microsoft 365 (Outlook) account. It is **out of scope for this version** (see Future).

## Goals

- One page on the Mac showing Gmail inbox mail grouped by sender, biggest senders first.
- Within each sender, emails split into **Marketing** and **Keep**. Deleting removes only the Marketing pile.
- Delete one sender's marketing with one click, or tick several senders and delete all their marketing together.
- Unsubscribe from a sender in one click when the sender supports it; otherwise open the sender's unsubscribe page.
- Mistakes are cheap: deletes go to Gmail Trash (30-day recovery), and the app can undo recent deletes.
- Free and private: no paid APIs; email data never leaves the Mac except calls to Google and the unsubscribe requests the owner triggers.

## Non-goals

- Outlook / Microsoft 365 in this version.
- Reading, replying to, or composing email. This is a cleaner, not a mail client.
- Marking as read, archiving, labeling, filters.
- Permanent deletion (emptying Trash).
- A single "delete all marketing everywhere" button.
- Running anywhere but the owner's Mac; multi-user; hosting; mobile.

## Anti-goals (failure even if it "works")

- Deleting a receipt, order/shipping update, school email, or anything else the owner needed. When unsure, the email is kept.
- Sending email content to any third party (including cloud AI).
- Silently visiting links in emails. Only explicit unsubscribe clicks trigger network requests to senders.

## Constraints and known risks

- **Platform:** macOS (Apple M5 Pro, 24 GB). Node 24 is installed. Ollama is not installed yet.
- **Gmail access:** the owner creates a Google Cloud project with an OAuth client of type "Desktop app" and adds themselves as a test user. The `gmail.modify` scope is restricted, so the app stays unverified in "Testing" mode, and **the refresh token expires every 7 days**. The app must detect this and show "Sign in again" instead of failing.
- **Volume:** ~15k+ messages on first sync. The first sync must show progress, survive interruption, and resume. Later syncs fetch only what's new.
- **Rate limits:** Gmail per-user quota. Use batch requests and back off on 429/403-rate errors.

## Approaches considered

1. **Local Node.js server + browser page (chosen).** Run one command and it serves a page on `127.0.0.1`. The server does OAuth, Gmail API calls, unsubscribe POSTs (a browser page can't do these because of CORS) and Ollama calls, and stores metadata in SQLite. It matches the owner's existing Node/TypeScript setup (job autofill project), so the only new install is Ollama.
2. **Same in Python.** Equivalent, but needs a newer Python than the system 3.9 and diverges from the owner's other projects. No advantage.
3. **Native Mac app in Swift.** More polished and could echo SwipeClean, but much more work for what is essentially a table with buttons.

The owner picked 1.

## Decided by the owner

- Runs as a page on the Mac, not on the phone.
- Group by sender, not one email at a time.
- Within a sender, delete only marketing; keep transactional mail.
- Classification = rules first, then a **local** model (Ollama) only for emails the rules are unsure about. No cloud AI.
- Node.js stack (approach 1).
- Bulk delete = tick several senders, then delete their marketing together. No single delete-everything button.
- Gmail only for now; Outlook later.

## How it works

### Account and sync

- "Connect Gmail" on the page runs the OAuth loopback flow. "Sign in again" appears whenever the token is expired or revoked.
- **Scope of mail:** every message currently in the Inbox, read or unread, which includes the Promotions/Updates/Social tabs. Spam, Trash, Sent and Drafts are excluded. *(Designer's call: the 15k figure is unread, but read promos in the inbox are the same junk.)*
- For each message, store only metadata: message id, thread id, from name + address, subject, date, unread flag, label ids (`CATEGORY_*`, `STARRED`, `IMPORTANT`), and the `List-Unsubscribe` / `List-Unsubscribe-Post` headers. **No bodies are fetched or stored.**
- First sync: `messages.list` (q/labels = Inbox), then `messages.get?format=metadata` with those headers, using batch requests. It saves progress so an interrupted sync resumes.
- Incremental sync via `historyId`. A "Refresh" button runs it; messages that left the inbox elsewhere drop out of the table.

### Grouping

- Group key = sender email address, lower-cased. Different addresses from the same brand stay separate rows. Display name = the most recent `From` name. *(Designer's call.)*
- Sort by Marketing count, descending. Rows show total, Marketing count, Keep count, and the date of the latest email. A search box filters senders by name or address.

### Classification (per message)

Each message gets `marketing`, `keep`, or `unsure`, plus a short reason shown on hover (e.g. "Promotions tab + unsubscribe header").

**Always keep (hard rules, checked first):**
- `STARRED`.
- Subject matches transactional patterns: order, receipt, invoice, shipped, shipping, delivered, delivery, tracking, confirmation, reservation, booking, payment, refund, return, password, verification code, security alert, statement, ticket, appointment.
- Sender local-part looks transactional: orders, order, receipts, billing, shipping, auto-confirm, account, security.
- Sender domain ends in `.edu`.

Gmail marks many promos `IMPORTANT`, so it is only a mild keep signal, not a hard rule.

**Marketing signals (scored):**
- `CATEGORY_PROMOTIONS` (strong).
- `List-Unsubscribe` header present (strong).
- Sender local-part like news, newsletter, marketing, promo, deals, offers, hello, info, email (medium).
- Subject promo patterns: %, off, sale, deal, new arrivals, limited time, exclusive, last chance, free shipping (medium).

**Decision:**
- Any hard keep → `keep`.
- One strong signal plus at least one more → `marketing`.
- No marketing signals → `keep`.
- Anything else → `unsure`.

**Local model pass:** `unsure` messages go to Ollama in batches (sender + subject only), asked to answer `marketing` or `keep` per item in JSON. The builder picks a small instruction-following model that runs well on 24 GB and documents it. If Ollama isn't running or answers badly, the message stays `unsure`, which the UI treats as **Keep**. Model answers are cached in SQLite and never recomputed. The page shows when the model pass is running and how many are left.

**Manual override:** in a sender's expanded view, each email has a toggle to move it between Marketing and Keep. Overrides beat everything and persist.

Rule lists live in one module, unit-tested with a fixture set of realistic sender/subject pairs, including tricky ones like "Your exclusive order offer!" and "Your order has shipped — plus 20% off your next".

### The page

```
[Gmail ✓ connected]   Inbox: 15,032   Marketing: 12,410   [Refresh]  [Undo last delete]
Search senders… ________          [Delete marketing from 14 selected senders (3,912 emails)]

☐  Sender        Marketing  Keep  Latest      Actions
☑  Old Navy          790     22   2 days ago  [Delete 790] [Unsubscribe ⚡]
☑  LinkedIn          600     40   today       [Delete 600] [Unsubscribe ↗]
☐  DoorDash          455      9   1 week ago  [Delete 455] [Unsubscribe ⚡]
   ▸ expanded: Marketing / Keep lists, subject + date + reason, toggle per email
```

- Sync progress bar during the first sync. The table fills in as senders arrive.
- **Per-row Delete N** asks for no confirmation, because it's recoverable and Undo exists. *(Designer's call, matching SwipeClean's low friction.)*
- **Bulk delete:** checkboxes per row plus "select all visible" (works with search). The bulk button shows sender and email counts. It asks for one confirmation listing the selected senders, then runs as a background job with a progress bar that resumes if interrupted. Rows update as each sender finishes. *(Designer's call: one confirmation, since bulk is the bigger blast radius.)*
- Delete = move to Gmail Trash (`messages.batchModify` adding `TRASH` if the API accepts it, otherwise `messages.trash` batched; builder verifies). Only messages classified `marketing` at the time of the click are deleted.
- **Undo:** each delete action (one row or one bulk job) is one entry on an undo stack stored in SQLite. "Undo last delete" untrashes that entry's messages and restores the rows. Several undos walk back in order.

### Unsubscribe

- Uses the most recent message from that sender with a `List-Unsubscribe` header.
- **⚡ one-click:** if `List-Unsubscribe-Post: List-Unsubscribe=One-Click` and an `https` URL are present, the server POSTs `List-Unsubscribe=One-Click` to that URL (RFC 8058). The page shows success or failure.
- **↗ open page:** if there's only an `https` URL (no one-click), open it in a new browser tab. The app never GETs it itself, since a GET might confirm or do something unexpected.
- **mailto only:** open the `mailto:` link, which hands off to the Mac's default mail app. The app does not send email (no send scope).
- No header: the button is disabled with the tooltip "This sender doesn't offer unsubscribe".
- The row is marked "Unsubscribed (date)". Unsubscribing never deletes; that's a separate click. There's no bulk unsubscribe in this version.

### Storage and security

- Server binds to `127.0.0.1` only.
- SQLite file and OAuth tokens live under `~/Library/Application Support/MailClean/` (tokens file mode 0600), not in the project folder.
- The OAuth client ID/secret live in a git-ignored local config file, with a committed example file. The repo may go public like SwipeClean, so nothing personal goes in it.
- README walks a non-expert through creating the Google Cloud OAuth client and test user, installing Ollama and the model, and running the app.

## Future (not in this version)

- **School Outlook via Microsoft Graph.** It needs an app registration in either the school tenant (often disabled for students) or the owner's own free Azure tenant, and the school may still block consent. Keep the provider code behind a small interface (list, fetch metadata, trash, untrash, incremental sync) so Outlook can be added later without touching classification, grouping or the page.

## Left to the builder

- Libraries (web framework, OAuth helper, SQLite binding, frontend approach). Keep the frontend simple; no heavy framework needed.
- Exact rule word lists and scoring weights, tuned against the fixture set.
- Ollama model choice and prompt.
- Batch sizes, retry/backoff details, paging for very large senders in the expanded view.
- Project layout and test setup. Classification, grouping and undo logic must be unit-tested independent of Gmail.
