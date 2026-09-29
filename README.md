# Coolie

**Discord ka 10 MB limit? Coolie utha lega.**

Discord caps free uploads at 10 MB. Coolie is a Discord bot and a small website that carry bigger files without Nitro. Type `/coolie`, pick who gets it, pick files on a web page, and Coolie delivers a message to their DMs that shows the upload progress live. Files vanish 1, 5 (default) or 24 hours after you finish.

Live at **https://coolie.raja-dev.me**. It runs on one Cloudflare Worker with R2 for files and D1 for state, and needs no server of its own.

<p align="center">
  <img src="docs/images/landing.png" alt="Coolie landing page: a railway porter carrying files as luggage" width="720">
</p>

## How it works for people

**1. In Discord**, type `/coolie` (add `expires:` for 1, 5 or 24 hours). Only you see the reply. It has a people-or-roles picker, a **Post here instead** / **Send to DMs instead** switch, and a **Pick files** button.

- **DMs (default):** pick people and/or roles (up to 25 picks, 20 people after roles are expanded). `@everyone` is refused. Bots are skipped. Pick nobody and Coolie posts in the channel instead.
- **Post here:** Coolie makes one post in the channel that tags the people and roles you picked. Roles are pinged as roles, so they aren't expanded or capped. A role that isn't mentionable, and `@everyone`, are tagged only when both you and the bot have **Mention @everyone, @here, and All Roles**.
- Switching keeps your picks. You can change both until the first upload starts.

**2. On the upload page**, files start uploading the moment you pick them. The first upload sets Coolie off:

- Everyone you picked gets a DM with an embed showing the files, a progress bar and the percentage, updated every few seconds.
- Anyone whose DMs are closed is pinged in the channel instead.
- Your private reply in Discord (and the upload page) tells you who got a DM, who got pinged in the channel, and who couldn't be reached. The picker disappears from the reply at this point.

**3. Tap finish** when the files are up. Every message flips to a green **Download** button with the file list and a "gone in" countdown. The message counts downloads and turns into "Gayab" when the files expire. Your private reply collapses to a summary with the same Download button.

**4. Friends tap Download**, which opens a page listing every file. If they open it early, the page shows live upload progress and fills in when you finish. Downloads go straight to the browser's download manager and resume if the connection drops.

<p align="center">
  <img src="docs/images/upload.png" alt="Upload page on a phone: who Coolie delivers to, and the coolie walking along the progress track" width="250">
  &nbsp;
  <img src="docs/images/delivered.png" alt="Sender's delivery report after finishing: who got the files in their DMs, and the link to share" width="250">
  &nbsp;
  <img src="docs/images/download.png" alt="Download page on a phone listing the files" width="250">
</p>

<sub>The phone screenshots come from a local demo drop. The art was generated with Codex's image generation.</sub>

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
    S->>D: /coolie
    D->>W: signed interaction
    W->>R: create drop
    W-->>S: private picker + "Pick files" link
    S->>D: pick people / roles
    D->>W: component interaction
    W->>D: list members of picked roles
    S->>W: first file
    W->>D: DM each person (channel ping if DMs closed)
    S->>W: upload 16 MiB parts
    W->>R: multipart upload
    W->>D: edit every message: live progress
    S->>W: finish
    W->>D: edit every message: Download button
    F->>W: /d/:id → /f/:id/:file
    W->>R: stream (Range)
    Note over W,R: cron every 15 min deletes expired files<br/>and edits every message to "Gayab"
```

| Route | Job |
|---|---|
| `POST /interactions` | Verifies Discord's Ed25519 signature, answers `/coolie` with a private picker and upload link, handles the picker, and registers the command on Discord's PING |
| `/s/:id#token` | Upload page. The token sits in the URL fragment, so it never reaches server logs, and only its SHA-256 is stored |
| `/api/drops/:id/…` | Create file (the first one triggers delivery), upload part (throttled live-progress edits), complete, remove, finish |
| `/d/:id` | Download page for friends; shows live progress until the sender finishes |
| `/f/:id/:file/:name` | Streams the file from R2 with Range support |
| Cron `*/15 * * * *` | Deletes expired files, marks drops expired, edits every Discord message; cancels uploads abandoned for 2 hours |

Downloads stop at the exact expiry time; the cron only reclaims storage. An R2 lifecycle rule (1 day) is the backstop.

## Limits

Set in `wrangler.jsonc` → `vars`:

| Var | Default | Meaning |
|---|---|---|
| `PUBLIC_ORIGIN` | `https://coolie.raja-dev.me` | Links and embed art in messages the cron edits |
| `MAX_FILE_GB` | `4` | Per file |
| `DAILY_QUOTA_GB` | `20` | Per sender, rolling 24 hours |
| `ALLOWED_GUILD_IDS` | empty | Comma-separated server IDs; empty allows any server the bot is in |

Up to 50 files per drop and 20 DM recipients. Each DM costs Discord API calls inside one Worker invocation, and live progress edits every delivered message at most once every 5 seconds.

## Privacy

- Anyone with the download link can download until it expires. Drop IDs are random and unguessable, but the link itself is the key.
- Files are not end-to-end encrypted in this version: they sit in R2 as uploaded. That keeps downloads native (resume, phone download managers) but means the R2 bucket owner could read them.
- Only the sender can add or remove files or change the picker. The upload token stays in the private reply and is never posted.
- DM delivery keeps the link out of the channel unless someone's DMs are closed; then that person is pinged in the channel with the same message.
- The bot keeps the latest interaction token for up to 14 minutes, only to edit your private reply with the delivery report, then deletes it.

## Setup

You need a Cloudflare account with R2 enabled, a domain on Cloudflare, and a Discord application.

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create jugaad-files     # storage keeps its original name
npx wrangler r2 bucket lifecycle add jugaad-files expire-1d --expire-days 1 --abort-multipart-days 1
npx wrangler d1 create jugaad                  # paste the database_id into wrangler.jsonc
npx wrangler d1 migrations apply jugaad --remote
npx wrangler secret put DISCORD_APPLICATION_ID # each prompts for the value
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_BOT_TOKEN
npm run deploy
```

Change the `routes` pattern and `PUBLIC_ORIGIN` in `wrangler.jsonc` to your own domain. Cron triggers also need a workers.dev subdomain on the account; opening **Workers & Pages** in the dashboard once creates it.

Discord Developer Portal:

1. **General Information → Interactions Endpoint URL:** `https://<your-domain>/interactions`. Saving it makes Discord send a signed PING; the Worker answers and registers `/coolie` itself from `src/commands.json` (bulk overwrite, so old commands disappear). Re-save the URL after editing the command definition.
2. **Installation:** Guild Install only, Install Link = None. **Bot:** Public Bot off, **Server Members Intent** on (needed to expand roles in the picker; picking people works without it).
   Saving those pages has wiped the Interactions Endpoint URL before (symptom: "The application did not respond" and no request in `wrangler tail`). Recheck it after any portal edit.
3. Invite: `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot+applications.commands&permissions=3072&integration_type=0`

The bot needs **View Channel** and **Send Messages** in the channels where people use `/coolie` (for the channel post and the closed-DM fallback). DMs need no permission, but each person must share a server with the bot and allow DMs from server members. The bot always shows as offline: it answers over HTTP instead of keeping a gateway connection.

## Development

```sh
npm run check                                    # generate types + typecheck
node scripts/smoke.mjs init                      # .dev.vars: throwaway signing key + fake Discord API
npx wrangler d1 migrations apply jugaad --local
npm run dev                                      # then, in another shell:
npm run smoke                                    # end-to-end: command → upload → download → expiry
```

The smoke test serves a fake Discord REST API on port 8788 and signs a fake `/coolie`. It then:

- picks two people, a role and `@everyone`, and checks role expansion, bot skipping and the `@everyone` refusal;
- uploads 40 MB in three parts and checks the DMs, the channel ping for a closed-DM user and the live progress edits;
- finishes and checks that every message flips to Download;
- checks the download byte for byte, including Range requests;
- expires the drop through the cron handler and checks the "Gayab" edits.

## Project layout

```
src/index.ts         Worker: routes, picker, delivery, upload API, downloads, cron cleanup
src/discord.ts       Signature check, command registration, picker, embeds, REST calls
src/db.ts            D1 queries
src/commands.json    /coolie definition
migrations/          D1 schema
public/              Landing, upload (send.*) and download (get.*) pages
public/art/          Generated illustrations (site) and embed thumbnails (Discord)
scripts/smoke.mjs    End-to-end test against wrangler dev
```
