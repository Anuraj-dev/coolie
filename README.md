# Jugaad

**Discord ka 10 MB limit? Jugaad hai.**

Discord caps free uploads at 10 MB. Jugaad is a Discord bot and a small website that get around it without Nitro. Type `/jugaad`, pick files on a web page, and the channel gets a **Download** button. Files vanish 1, 5 (default) or 24 hours after posting.

Live at **https://jugaad.raja-dev.me**. It runs on one Cloudflare Worker with R2 for files and D1 for state, and needs no server of its own.

<p align="center">
  <img src="docs/images/landing.png" alt="Jugaad landing page: Discord ka 10 MB limit? Jugaad hai." width="720">
</p>

## How it looks

**1. In Discord**, type `/jugaad`. Only you see the reply, which has a **Pick files** button. Add `to:@friend` to ping someone and `expires:` to pick 1, 5 or 24 hours.

**2. On the upload page**, files start uploading the moment you pick them. You can queue several, remove one, or tap **Post to Discord** early and it posts as soon as the last upload finishes.

**3. In the channel**, the bot posts the drop. The message counts downloads and turns into "gayab" when the files expire.

<p align="center">
  <img src="docs/images/discord-message.png" alt="Jugaad bot message in Discord with a Download button" width="560">
</p>

**4. Friends tap Download**, which opens a page listing every file. Downloads go straight to the browser's download manager and resume if the connection drops.

<p align="center">
  <img src="docs/images/upload.png" alt="Upload page on a phone, mid-upload with speed and time left" width="300">
  &nbsp;&nbsp;
  <img src="docs/images/download.png" alt="Download page on a phone listing three files" width="300">
</p>

<sub>The phone screenshots come from a local demo drop.</sub>

## Why it's fast

- **Uploads stream through the Worker into R2**, split into 16 MiB parts with 4 in flight at once. A failed part retries on its own without restarting the file.
- **The sender can leave** once uploading finishes, because the files are stored in R2.
- **Downloads stream from R2** through Cloudflare's network and support HTTP Range, so a browser or download manager can pause and resume.
- **The screen stays awake** while uploading (Wake Lock), and the page warns before you close it mid-upload.

## How it works

```mermaid
sequenceDiagram
    participant S as Sender
    participant D as Discord
    participant W as Worker
    participant R as R2 + D1
    participant F as Friends
    S->>D: /jugaad
    D->>W: signed interaction
    W->>R: create drop
    W-->>S: private "Pick files" link
    S->>W: upload 16 MiB parts
    W->>R: multipart upload
    S->>W: Post to Discord
    W->>D: channel message + Download button
    F->>W: /d/:id → /f/:id/:file
    W->>R: stream (Range)
    Note over W,R: cron every 15 min deletes expired files<br/>and edits the message to "expired"
```

| Route | Job |
|---|---|
| `POST /interactions` | Verifies Discord's Ed25519 signature, answers `/jugaad` with a private upload link, and registers the command on Discord's PING |
| `/s/:id#token` | Upload page. The token sits in the URL fragment, so it never reaches server logs, and only its SHA-256 is stored |
| `/api/drops/:id/…` | Create file, upload part, complete, remove, finish (post to Discord) |
| `/d/:id` | Download page for friends |
| `/f/:id/:file/:name` | Streams the file from R2 with Range support |
| Cron `*/15 * * * *` | Deletes expired files, marks drops expired, edits the Discord message; aborts uploads abandoned for 2 hours |

Downloads stop at the exact expiry time; the cron only reclaims storage. An R2 lifecycle rule (1 day) is the backstop.

## Limits

Set in `wrangler.jsonc` → `vars`:

| Var | Default | Meaning |
|---|---|---|
| `MAX_FILE_GB` | `4` | Per file |
| `DAILY_QUOTA_GB` | `20` | Per sender, rolling 24 hours |
| `ALLOWED_GUILD_IDS` | empty | Comma-separated server IDs; empty allows any server the bot is in |

Up to 50 files per drop.

## Privacy

- Anyone with the download link can download until it expires. Drop IDs are random and unguessable, but the link itself is the key.
- Files are not end-to-end encrypted in this version: they sit in R2 as uploaded. That keeps downloads native (resume, phone download managers) but means the R2 bucket owner could read them.
- Only the sender can add or remove files. The upload token stays in the private reply and is never posted.

## Setup

You need a Cloudflare account with R2 enabled, a domain on Cloudflare, and a Discord application.

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create jugaad-files
npx wrangler r2 bucket lifecycle add jugaad-files expire-1d --expire-days 1 --abort-multipart-days 1
npx wrangler d1 create jugaad                  # paste the database_id into wrangler.jsonc
npx wrangler d1 migrations apply jugaad --remote
npx wrangler secret put DISCORD_APPLICATION_ID # each prompts for the value
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_BOT_TOKEN
npm run deploy
```

Change the `routes` pattern in `wrangler.jsonc` to your own domain. Cron triggers also need a workers.dev subdomain on the account; opening **Workers & Pages** in the dashboard once creates it.

Discord Developer Portal:

1. **General Information → Interactions Endpoint URL:** `https://<your-domain>/interactions`. Saving it makes Discord send a signed PING; the Worker answers and registers `/jugaad` itself from `src/commands.json`. Re-save the URL after editing the command definition.
2. **Installation:** Guild Install only, Install Link = None. **Bot:** Public Bot off.
   Saving those pages has wiped the Interactions Endpoint URL before (symptom: "The application did not respond" and no request in `wrangler tail`). Recheck it after any portal edit.
3. Invite: `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot+applications.commands&permissions=3072&integration_type=0`

The bot needs **View Channel** and **Send Messages** in the channels where people use `/jugaad`. It always shows as offline: it answers over HTTP instead of keeping a gateway connection.

## Development

```sh
npm run check                                    # generate types + typecheck
node scripts/smoke.mjs init                      # .dev.vars with a throwaway signing key
npx wrangler d1 migrations apply jugaad --local
npm run dev                                      # then, in another shell:
npm run smoke                                    # end-to-end: command → upload → download → expiry
```

The smoke test signs a fake `/jugaad`, uploads 40 MB in three parts, checks the download byte for byte (including Range requests), and expires the drop through the cron handler.

## Project layout

```
src/index.ts         Worker: routes, upload API, downloads, cron cleanup
src/discord.ts       Signature check, command registration, channel messages
src/db.ts            D1 queries
src/commands.json    /jugaad definition
migrations/          D1 schema
public/              Landing, upload (send.*) and download (get.*) pages
scripts/smoke.mjs    End-to-end test against wrangler dev
```
