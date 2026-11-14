<p align="center">
  <img src="public/icon-192.png" alt="Coolie logo" width="88" height="88" />
</p>

<h1 align="center">Coolie</h1>

<p align="center">
  Discord caps uploads at 10 MB. Coolie carries bigger files to your friends' DMs, without Nitro.<br />
  Type `/coolie`, pick the files on a web page, and they watch the upload arrive live.
</p>

<p align="center">
  <a href="https://coolie.raja-dev.me">Live site</a>
  ·
  <a href="#getting-started">Getting started</a>
  ·
  <a href="#discord-app">Discord app</a>
  ·
  <a href="#privacy">Privacy</a>
</p>

<p align="center">
  <img src="docs/images/landing.png" alt="Coolie landing page: a red-turbaned porter walks along a railway platform with a stack of suitcases on his head, beside a blue train" width="720" />
</p>

Discord ka 10 MB limit? Coolie utha lega.

Coolie is a Discord bot and a small website for sending files larger than Discord allows. You choose who gets the files, pick them on the upload page, and each person gets a DM that shows the upload progress live. When the upload is done, the same message turns into a Download button. The files vanish 1, 5 or 24 hours later, and the message turns into "Gayab".

The whole app runs as one Cloudflare Worker, with R2 for file storage and D1 for state. There is no server to run. You need a Cloudflare account with R2 enabled, a domain on Cloudflare, and a Discord application.

## What you get

- **Delivery to DMs, with a channel fallback.** Each picked person gets a DM. Anyone with DMs closed is pinged in the channel instead. A Discord outage marks that person as failed and never posts publicly.
- **Live progress in every message.** Coolie edits each delivered message with a progress bar, at most once every 5 seconds.
- **Parts that retry on their own.** Each file uploads in 16 MiB parts, four at a time. A part that fails with a network error, a 5xx, a 408 or a 429 retries up to five times with backoff, and the rest of the file keeps going.
- **Files stored in R2, not on your machine.** Uploads stream through the Worker into an R2 multipart upload. After you tap *Done*, downloads come straight from R2, so friends don't need you online.
- **Downloads that resume.** Downloads stream from R2 with HTTP Range support, so a browser or download manager can pause and resume them.
- **Expiry enforced to the second.** Files last 1, 5 or 24 hours after you tap *Done*. Downloads stop at the exact expiry time, and a cron job deletes the objects every 15 minutes.
- **Quotas set in one file.** The per-file size and the per-sender daily quota live in `wrangler.jsonc`. A drop holds up to 50 files.
- **Wake lock and a close warning.** The screen stays awake during an upload, and the tab asks before you close it mid-upload.

## Using Coolie

1. In Discord, type `/coolie`. Add `expires:` to choose 1, 5 or 24 hours. The default is 5 hours. Only you see the reply. It has a people-or-roles picker, a mode switch and a *Pick files* button.
2. Choose where the files go. In DM mode, each person you pick gets a DM. Picked roles expand to their members, and Coolie carries to 20 people at most. Coolie skips bots and refuses `@everyone`. Pick nobody and Coolie posts in the channel. *Post here instead* switches to one channel message that tags the people and roles you picked. A role that isn't mentionable, and `@everyone`, get tagged only when you and the bot both have *Mention @everyone, @here, and All Roles*. You can change your picks and the mode until the first upload starts.
3. Tap *Pick files* and add files. The first file starts delivery, and every message shows the upload progress from then on.
4. Tap *Done* when the files are up. Every message gets a Download button, a file list and a countdown. Your private reply becomes a summary with the same button.

Friends tap Download to open a page that lists every file. If they open it before you finish, the page shows the live upload progress and fills in when you do.

<p align="center">
  <img src="docs/images/upload.png" alt="Upload page on a phone: the people Coolie delivers to by DM, a progress bar at 28 percent, and the Done button" width="250" />
  &nbsp;
  <img src="docs/images/delivered.png" alt="Sender's delivery report on a phone after finishing: three people marked as in their DMs, and the share link" width="250" />
  &nbsp;
  <img src="docs/images/download.png" alt="Download page on a phone listing three files, each with a Download button, and a Download all button" width="250" />
</p>

<p align="center">
  <img src="docs/images/discord-message.png" alt="Discord message from the Coolie bot: one file of 247 MB, gone in 49 minutes, one download counted, and a Download button" width="480" />
</p>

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
    S->>W: done
    W->>D: edit every message: Download button
    F->>W: /d/:id → /f/:id/:file
    W->>R: stream (Range)
    Note over W,R: cron every 15 min deletes expired files<br/>and edits every message to "Gayab"
```

| Route | Job |
|---|---|
| `POST /interactions` | Verifies Discord's Ed25519 signature, answers `/coolie` with a private picker and upload link, handles the picker, and registers the command when Discord sends its PING |
| `/s/:id#token` | Upload page. The token sits in the URL fragment, so it never reaches server logs. Only its SHA-256 is stored |
| `/api/drops/:id/…` | Create file, upload part, complete, remove, finish. The first file created starts delivery. Part uploads trigger throttled live-progress edits |
| `/d/:id` | Download page for friends. Shows live progress until the sender finishes |
| `/f/:id/:file/:name` | Streams the file from R2 with Range support |
| Cron `*/15 * * * *` | Deletes expired files, marks drops expired and edits their messages. Makes at most 40 edits per run. Cancels drops still open 2 hours after `/coolie` |

Downloads stop at the exact expiry time, so the cron only reclaims storage. An R2 lifecycle rule that deletes objects after one day is the backstop.

## Getting started

You deploy Coolie to your own Cloudflare account. Start with the Worker, then create the Discord app.

### Deploy the Worker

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

Change the `routes` pattern and `PUBLIC_ORIGIN` in `wrangler.jsonc` to your own domain. The cron trigger also needs a workers.dev subdomain on the account. Open *Workers & Pages* in the dashboard once to create it.

### Discord app

Set these up in the Discord Developer Portal.

1. *General Information → Interactions Endpoint URL:* `https://<your-domain>/interactions`. Saving it makes Discord send a signed PING. The Worker answers it and registers `/coolie` from `src/commands.json`. That is a bulk overwrite, so old commands disappear. Save the URL again after you change the command definition.
2. *Installation:* Guild Install only, with Install Link set to None. *Bot:* Public Bot off, and *Server Members Intent* on. The intent lets the picker expand roles into DMs. Picking individual people works without it.
   Saving these pages has wiped the Interactions Endpoint URL before. The symptom is "The application did not respond" with no request in `wrangler tail`. Check the URL again after any portal edit.
3. Invite the bot with `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot+applications.commands&permissions=3072&integration_type=0`. Permission 3072 is View Channel and Send Messages.

The bot needs View Channel and Send Messages in the channels where people use `/coolie`, for the channel post and the closed-DM fallback. DMs need no permission. Each person must share a server with the bot and allow DMs from server members. The bot shows as offline because it answers over HTTP and keeps no gateway connection.

## Configuration

These variables live under `vars` in `wrangler.jsonc`:

| Var | Default | Meaning |
|---|---|---|
| `PUBLIC_ORIGIN` | `https://coolie.raja-dev.me` | Base URL for links and embed art in Discord messages |
| `MAX_FILE_GB` | `4` | Largest single file |
| `DAILY_QUOTA_GB` | `20` | Bytes a sender can upload per rolling 24 hours |
| `ALLOWED_GUILD_IDS` | empty | Comma-separated server IDs. Empty allows any server the bot is in |

The secrets `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` and `DISCORD_BOT_TOKEN` are set with `npx wrangler secret put`.

Fixed in `src/index.ts`: 50 files per drop, 20 DM recipients, a 2 hour upload window and 16 MiB parts.

## Privacy

- Anyone with a download link can download until the files expire. Drop IDs are random, but the link itself is the key.
- Files are not end-to-end encrypted. They sit in R2 as uploaded. That keeps downloads native, with resume and phone download managers, but the owner of the R2 bucket can read them.
- Only the sender can add or remove files or change the picker. The upload token lives in the private reply and in the upload link. The Worker stores only its SHA-256.
- The channel sees the drop only when someone's DMs are closed or the sender picks *Post here instead*.
- The bot stores your latest interaction token in D1 and uses it to edit your private reply for 14 minutes. After that it stops using the token.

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
public/art/          Illustrations for the site and the Discord embed thumbnails
scripts/smoke.mjs    End-to-end test against wrangler dev
```

## License

MIT. See [LICENSE](LICENSE).
