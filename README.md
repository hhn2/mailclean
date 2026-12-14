# MailClean

A small app that runs on your Mac and helps you clean marketing email out of your Gmail inbox. It groups inbox mail by sender, flags what looks like marketing, and lets you move it to Trash in bulk or unsubscribe.

## What it does and doesn't do

- Reads only message headers (sender, subject, unsubscribe info). It never downloads email bodies.
- Looks at mail in your Inbox, read or unread, and groups it by sender.
- Marks senders as marketing, keep, or unsure. Anything unclear (unsure) is kept, never deleted.
- Deletes only move mail to Gmail Trash, where Gmail keeps it for 30 days. Nothing is permanently deleted. The in-app Undo reverts your most recent delete, one at a time.
- Unsubscribe only happens when you click it, and only for senders that support one-click unsubscribe.
- Your data is stored only on your computer. The app talks to Google (Gmail) and, only when you click Unsubscribe, to that sender. The server listens on `127.0.0.1` only (port 4747). It never sends mail (the Gmail permission it asks for is `gmail.modify`, with no send access).

## Requirements

- macOS with Node 24 (`node --version` should say v24 or higher). It is required: the app runs TypeScript natively and uses `node:sqlite`
- A Google account with Gmail
- Optional: [Ollama](https://ollama.com) for a smarter second opinion on unclear senders

## Setup

### 1. Create Google credentials

Google requires every app that reads Gmail to have its own credentials. You make them once, for free.

1. Go to <https://console.cloud.google.com> and sign in.
2. Create a project (top bar, project picker, New Project). Name it anything, for example `MailClean`.
3. Open **APIs & Services > Library**, search for **Gmail API**, and click **Enable**.
4. Open **APIs & Services > OAuth consent screen** (it may be called **Google Auth Platform**). Choose user type **External** and fill in the app name and your email. Leave the app in **Testing** status. Do not publish it.
5. On the **Audience** page (or the **Test users** step), click **Add users** and add your own address, for example `you@gmail.com`.
6. Open **APIs & Services > Credentials > Create credentials > OAuth client ID**. (In the newer console the Clients page only appears after you have set up the consent screen's Branding and Audience in steps 4 and 5; finish those first.)
   Then set **Application type** to **Desktop app** and click Create.
7. Copy the **Client ID** and **Client secret** shown. If you close the dialog, reopen the client from **Credentials** to see them again.

The app signs in through `http://127.0.0.1:4747/oauth/callback`. A Desktop app client allows this local address automatically, so there is nothing to register. You won't be asked for a redirect URI for a Desktop app client.

### 2. Add them to the project

From the project folder:

```
cp config.example.json config.local.json
```

Edit `config.local.json`:

```json
{
  "clientId": "your-client-id-from-google",
  "clientSecret": "your-client-secret-from-google",
  "ollamaModel": "qwen2.5:7b"
}
```

`config.local.json` is git-ignored, so your secret is never committed. `ollamaModel` is optional.

### 3. Install and run

Run these from the project folder (the app reads `config.local.json` from the folder you start it in):

```
npm install
npm run build:web
npm start
```

Open <http://127.0.0.1:4747> and click sign in. Google will warn that the app is unverified, because it is your own test app. Choose Advanced, then continue.

If Google instead shows **Access blocked: ... has not completed the Google verification process** (error 403 `access_denied`), you were not added as a test user. Go back to step 5, add the exact Gmail address you are signing in with, save, and try again.

The first sync of a large inbox (say 15,000 emails) takes a few minutes. After that, syncs are quick.

### 4. Optional: Ollama

Without Ollama the app still works, using its built-in rules. With it, unclear senders get a second look from a local model (nothing leaves your Mac).

```
brew install ollama
ollama serve
ollama pull qwen2.5:7b
```

Keep `ollama serve` running in another Terminal tab while you use MailClean.

## Good to know

- **Sign in again after 7 days.** While a Google app is in Testing mode, its sign-in expires after 7 days. When that happens the page shows **Sign in again**. Click it. Your data is kept.
- **Undo.** The in-app Undo reverts your most recent deletes, one at a time. Gmail's Trash keeps the mail for 30 days, so you can also restore it there.
- **Unsure means keep.** Only senders judged to be marketing are ever trashed.

## Checking the Gmail connection (optional)

`scripts/live-check.ts` is a manual test against your real mailbox. It signs in if needed (it prints a URL to open), then prints your Gmail history id, a few inbox senders and subjects. If you pass a message id, it also moves that one message to Trash, waits 10 seconds, and moves it back to the Inbox. Pick a marketing message you do not mind touching. If the script stops midway, that message is in Gmail Trash; restore it from there.

```
node scripts/live-check.ts <messageId>
```

Leave out `<messageId>` to skip the Trash step. Stop MailClean first, because both use port 4747.

## Where your data lives and how to reset

Everything is in `~/Library/Application Support/MailClean/`:

- `mailclean.db` is the local copy of message headers and verdicts.
- `tokens.json` is your Google sign-in (readable only by you).

To start fresh, quit the app and delete that folder. You will sign in and sync again. To revoke access completely, also remove MailClean at <https://myaccount.google.com/permissions>.

## Development

```
npm test          # vitest
npm run typecheck # tsc --noEmit
```

## Project layout

```
src/core/     classification, grouping and header parsing (pure logic)
src/server/   Hono server, Gmail and Ollama clients, SQLite store, sync, deleter, config
src/web/      browser UI source, bundled to public/app.js by npm run build:web
public/       index.html, style.css and the built app.js
scripts/      live-check.ts, the manual Gmail check
config.example.json   template for config.local.json
```

## License

MIT, see `LICENSE`.
