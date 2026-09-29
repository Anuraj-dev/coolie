import { bytesSentToday, doneFiles, getDrop, getFile, type Drop } from "./db";
import {
  InteractionType,
  ResponseType,
  displayName,
  dropMessage,
  editMessage,
  ephemeral,
  formatBytes,
  postMessage,
  registerCommands,
  verifyInteraction,
  type Interaction,
} from "./discord";

// Every part except the last must be exactly this size (an R2 multipart rule). It stays well under
// the Workers request-body limit and keeps a failed-part retry cheap on mobile.
const PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
const MAX_FILES_PER_DROP = 50;
// How long the sender's private link accepts uploads before the drop is abandoned.
const UPLOAD_WINDOW_MS = 2 * 3600_000;
const TTL_CHOICES = [1, 5, 24];
const DEFAULT_TTL_HOURS = 5;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    let m: RegExpMatchArray | null;

    try {
      if (path === "/interactions" && method === "POST") return await handleInteraction(request, env, ctx, url.origin);

      // Pretty links for the two pages; the page script reads the drop ID from the path.
      if (/^\/s\/[\w-]+\/?$/.test(path)) return env.ASSETS.fetch(new URL("/send", url));
      if (/^\/d\/[\w-]+\/?$/.test(path)) return env.ASSETS.fetch(new URL("/get", url));

      if ((m = path.match(/^\/f\/([\w-]+)\/([\w-]+)(?:\/[^/]*)?$/)) && (method === "GET" || method === "HEAD"))
        return await download(request, env, ctx, url.origin, m[1], m[2]);

      if ((m = path.match(/^\/api\/drops\/([\w-]+)(\/.*)?$/))) {
        const drop = await getDrop(env.DB, m[1]);
        if (!drop) return error(404, "No jugaad here.");
        return await api(request, env, url.origin, drop, m[2] ?? "");
      }
    } catch (e) {
      console.error(e);
      return error(500, "Something broke. Try again.");
    }
    return error(404, "Not found");
  },

  async scheduled(_event, env) {
    await cleanup(env);
  },
} satisfies ExportedHandler<Env>;

// ─── Discord ────────────────────────────────────────────────────────────────

async function handleInteraction(request: Request, env: Env, ctx: ExecutionContext, origin: string): Promise<Response> {
  const body = await verifyInteraction(request, env.DISCORD_PUBLIC_KEY);
  if (body === null) return new Response("Bad signature", { status: 401 });
  const interaction = JSON.parse(body) as Interaction;

  // Discord sends a signed PING when the Interactions Endpoint URL is saved, which makes it the
  // natural moment to (re-)register /jugaad without anyone handling the bot token by hand.
  if (interaction.type === InteractionType.Ping) {
    ctx.waitUntil(registerCommands(env.DISCORD_APPLICATION_ID, env.DISCORD_BOT_TOKEN).catch((e) => console.error(e)));
    return Response.json({ type: ResponseType.Pong });
  }
  if (interaction.type !== InteractionType.ApplicationCommand || interaction.data?.name !== "jugaad")
    return ephemeral("I only know `/jugaad`.");

  const { guild_id, channel_id } = interaction;
  if (!guild_id || !channel_id) return ephemeral("Use `/jugaad` in a server channel.");
  const allowed = env.ALLOWED_GUILD_IDS.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(guild_id)) return ephemeral("Jugaad isn't enabled in this server.");

  const sender = displayName(interaction);
  const now = Date.now();
  const quota = gb(env.DAILY_QUOTA_GB);
  const used = await bytesSentToday(env.DB, sender.id, now);
  if (used >= quota)
    return ephemeral(`You've sent ${formatBytes(used)} in the last 24h — that's the limit. Thoda ruk jao.`);

  const options = Object.fromEntries((interaction.data.options ?? []).map((o) => [o.name, o.value]));
  const ttl = TTL_CHOICES.includes(Number(options.expires)) ? Number(options.expires) : DEFAULT_TTL_HOURS;
  const to = typeof options.to === "string" ? options.to : null;

  const id = randomId(12);
  const token = randomId(32);
  await env.DB.prepare(
    `INSERT INTO drops (id, token_hash, sender_id, sender_name, guild_id, channel_id, to_user_id, ttl_hours, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, await sha256(token), sender.id, sender.name.slice(0, 80), guild_id, channel_id, to, ttl, now)
    .run();

  // The token rides in the URL fragment so it never reaches server logs or Referer headers.
  return ephemeral(
    `Only you can see this. Pick your files and I'll post them here — they vanish ${ttl}h after posting.\n` +
      `-# Link works for 2 hours. Don't share it; it lets anyone upload as you.`,
    { label: "Pick files", url: `${origin}/s/${id}#${token}` },
  );
}

async function refreshMessage(env: Env, origin: string, drop: Drop) {
  if (!drop.message_id) return;
  const files = await doneFiles(env.DB, drop.id);
  const body = dropMessage(drop, summarize(files), `${origin}/d/${drop.id}`);
  await editMessage(env.DISCORD_BOT_TOKEN, drop.channel_id, drop.message_id, body);
}

// ─── Upload API (sender) and drop info (both) ───────────────────────────────

async function api(request: Request, env: Env, origin: string, drop: Drop, rest: string): Promise<Response> {
  const method = request.method;
  const isSender = await ownsDrop(request, drop);
  const now = Date.now();
  let m: RegExpMatchArray | null;

  if (rest === "" && method === "GET") return dropInfo(env, origin, drop, isSender, now);

  // Everything below mutates an open drop and is sender-only.
  if (!isSender) return error(403, "This link isn't yours.");
  if (drop.status !== "open") return error(409, "This jugaad was already posted.");
  if (drop.created_at + UPLOAD_WINDOW_MS < now) return error(410, "This upload link expired. Run /jugaad again.");

  if (rest === "/files" && method === "POST") {
    const { name, size, type } = await request.json<{ name?: unknown; size?: unknown; type?: unknown }>();
    if (typeof name !== "string" || !name.trim()) return error(400, "File needs a name.");
    if (!Number.isSafeInteger(size) || (size as number) <= 0) return error(400, "Empty files can't be sent.");
    const bytes = size as number;
    const maxFile = gb(env.MAX_FILE_GB);
    if (bytes > maxFile) return error(413, `Max ${formatBytes(maxFile)} per file.`);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM files WHERE drop_id = ? AND status != 'aborted'")
      .bind(drop.id)
      .first<number>("n");
    if ((count ?? 0) >= MAX_FILES_PER_DROP) return error(413, `Max ${MAX_FILES_PER_DROP} files per jugaad.`);
    const used = await bytesSentToday(env.DB, drop.sender_id, now);
    const quota = gb(env.DAILY_QUOTA_GB);
    if (used + bytes > quota) return error(413, `That goes over your ${formatBytes(quota)}/day limit.`);

    const fileId = randomId(8);
    const contentType = typeof type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream";
    const upload = await env.FILES.createMultipartUpload(objectKey(drop.id, fileId), {
      httpMetadata: { contentType },
    });
    await env.DB.prepare(
      "INSERT INTO files (drop_id, id, name, size, type, upload_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(drop.id, fileId, cleanName(name), bytes, contentType, upload.uploadId, now)
      .run();
    return Response.json({ fileId, partSize: PART_SIZE });
  }

  if ((m = rest.match(/^\/files\/([\w-]+)(\/.*)?$/))) {
    const file = await getFile(env.DB, drop.id, m[1]);
    if (!file) return error(404, "Unknown file.");
    const sub = m[2] ?? "";
    const key = objectKey(drop.id, file.id);

    if (sub === "" && method === "DELETE") {
      if (file.status === "uploading") await env.FILES.resumeMultipartUpload(key, file.upload_id).abort().catch(() => {});
      if (file.status === "done") await env.FILES.delete(key);
      await setFileStatus(env, file.drop_id, file.id, "aborted");
      return Response.json({ ok: true });
    }

    if (file.status !== "uploading") return error(409, "File isn't uploading.");

    if ((m = sub.match(/^\/parts\/(\d+)$/)) && method === "PUT") {
      const partNumber = Number(m[1]);
      const expectedParts = Math.ceil(file.size / PART_SIZE);
      const length = Number(request.headers.get("content-length"));
      if (partNumber < 1 || partNumber > Math.min(expectedParts, MAX_PARTS)) return error(400, "Bad part number.");
      if (!request.body || !(length > 0) || length > PART_SIZE) return error(400, "Bad part size.");
      const part = await env.FILES.resumeMultipartUpload(key, file.upload_id).uploadPart(partNumber, request.body);
      return Response.json(part);
    }

    if (sub === "/complete" && method === "POST") {
      const { parts } = await request.json<{ parts?: R2UploadedPart[] }>();
      if (!Array.isArray(parts) || parts.length !== Math.ceil(file.size / PART_SIZE)) return error(400, "Missing parts.");
      const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const object = await env.FILES.resumeMultipartUpload(key, file.upload_id).complete(sorted);
      if (object.size !== file.size) {
        await env.FILES.delete(key);
        await setFileStatus(env, drop.id, file.id, "aborted");
        return error(400, "Upload came out the wrong size. Try that file again.");
      }
      await setFileStatus(env, drop.id, file.id, "done");
      return Response.json({ ok: true });
    }
  }

  if (rest === "/finish" && method === "POST") {
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM files WHERE drop_id = ? AND status = 'uploading'")
      .bind(drop.id)
      .first<number>("n");
    if (pending) return error(409, "Some files are still uploading.");
    const files = await doneFiles(env.DB, drop.id);
    if (!files.length) return error(400, "Add at least one file.");

    const expiresAt = now + drop.ttl_hours * 3600_000;
    // The status guard makes a double-tap or retry post only once.
    const claimed = await env.DB.prepare(
      "UPDATE drops SET status = 'ready', expires_at = ? WHERE id = ? AND status = 'open'",
    )
      .bind(expiresAt, drop.id)
      .run();
    if (!claimed.meta.changes) return error(409, "This jugaad was already posted.");

    const ready: Drop = { ...drop, status: "ready", expires_at: expiresAt };
    const downloadUrl = `${origin}/d/${drop.id}`;
    try {
      const messageId = await postMessage(
        env.DISCORD_BOT_TOKEN,
        drop.channel_id,
        dropMessage(ready, summarize(files), downloadUrl),
      );
      await env.DB.prepare("UPDATE drops SET message_id = ? WHERE id = ?").bind(messageId, drop.id).run();
      return Response.json({ url: downloadUrl, expiresAt, posted: true });
    } catch (e) {
      // Files are live either way; the sender can share the link by hand.
      console.error(e);
      return Response.json({ url: downloadUrl, expiresAt, posted: false });
    }
  }

  return error(404, "Not found");
}

async function dropInfo(env: Env, origin: string, drop: Drop, isSender: boolean, now: number) {
  const base = { id: drop.id, senderName: drop.sender_name, ttlHours: drop.ttl_hours, expiresAt: drop.expires_at };
  const expired = drop.status === "expired" || (drop.expires_at !== null && drop.expires_at <= now);
  if (expired) return Response.json({ ...base, status: "expired" }, { status: 410 });

  if (isSender) {
    const quota = gb(env.DAILY_QUOTA_GB);
    const used = await bytesSentToday(env.DB, drop.sender_id, now);
    const uploadOpen = drop.status === "open" && drop.created_at + UPLOAD_WINDOW_MS > now;
    return Response.json({
      ...base,
      status: uploadOpen || drop.status !== "open" ? drop.status : "abandoned",
      url: `${origin}/d/${drop.id}`,
      maxFileBytes: gb(env.MAX_FILE_GB),
      quotaLeftBytes: Math.max(0, quota - used),
    });
  }

  if (drop.status !== "ready") return error(404, "This jugaad hasn't been posted yet.");
  const files = await doneFiles(env.DB, drop.id);
  return Response.json({
    ...base,
    status: "ready",
    files: files.map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size,
      type: f.type,
      url: `${origin}/f/${drop.id}/${f.id}/${encodeURIComponent(f.name)}`,
    })),
  });
}

// ─── Download ───────────────────────────────────────────────────────────────

async function download(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  dropId: string,
  fileId: string,
): Promise<Response> {
  const drop = await getDrop(env.DB, dropId);
  // Expiry is enforced here to the second; the cron only reclaims storage.
  if (!drop || drop.status !== "ready" || !drop.expires_at || drop.expires_at <= Date.now())
    return new Response("📭 Gayab. This jugaad expired or never existed.", { status: 410 });
  const file = await getFile(env.DB, dropId, fileId);
  if (!file || file.status !== "done") return new Response("File not found.", { status: 404 });

  const range = parseRange(request.headers.get("range"));
  const object = await env.FILES.get(objectKey(dropId, fileId), range ? { range } : {}).catch((e) => {
    // R2 rejects ranges past the end of the object.
    if (range) return "unsatisfiable" as const;
    throw e;
  });
  if (object === "unsatisfiable")
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${file.size}` } });
  if (!object) return new Response("File not found.", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, no-store");
  headers.set("content-disposition", contentDisposition(file.name));

  let status = 200;
  let offset = 0;
  let length = object.size;
  if (range) {
    if ("suffix" in range) {
      length = Math.min(range.suffix, object.size);
      offset = object.size - length;
    } else {
      offset = range.offset;
      length = Math.min(range.length ?? Infinity, object.size - offset);
    }
    status = 206;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
  }
  headers.set("content-length", String(length));

  // Count a download once per fresh start, not per resume chunk.
  if (request.method === "GET" && offset === 0) ctx.waitUntil(countDownload(env, origin, dropId));

  return new Response(request.method === "HEAD" ? null : object.body, { status, headers });
}

async function countDownload(env: Env, origin: string, dropId: string) {
  const drop = await env.DB.prepare("UPDATE drops SET downloads = downloads + 1 WHERE id = ? RETURNING *")
    .bind(dropId)
    .first<Drop>();
  if (drop) await refreshMessage(env, origin, drop).catch((e) => console.error(e));
}

// ─── Cleanup (cron) ─────────────────────────────────────────────────────────

async function cleanup(env: Env) {
  const now = Date.now();
  const expired = await env.DB.prepare("SELECT * FROM drops WHERE status = 'ready' AND expires_at <= ? LIMIT 50")
    .bind(now)
    .all<Drop>();
  for (const drop of expired.results) {
    await deleteDropFiles(env, drop.id);
    await env.DB.prepare("UPDATE drops SET status = 'expired' WHERE id = ?").bind(drop.id).run();
    if (drop.message_id) {
      const files = await doneFiles(env.DB, drop.id);
      await editMessage(
        env.DISCORD_BOT_TOKEN,
        drop.channel_id,
        drop.message_id,
        dropMessage({ ...drop, status: "expired" }, summarize(files), ""),
      ).catch((e) => console.error(e));
    }
  }

  const abandoned = await env.DB.prepare("SELECT * FROM drops WHERE status = 'open' AND created_at <= ? LIMIT 50")
    .bind(now - UPLOAD_WINDOW_MS)
    .all<Drop>();
  for (const drop of abandoned.results) {
    await deleteDropFiles(env, drop.id);
    await env.DB.prepare("UPDATE drops SET status = 'abandoned' WHERE id = ?").bind(drop.id).run();
  }
}

async function deleteDropFiles(env: Env, dropId: string) {
  const { results } = await env.DB.prepare("SELECT * FROM files WHERE drop_id = ? AND status = 'uploading'")
    .bind(dropId)
    .all<{ id: string; upload_id: string }>();
  for (const f of results)
    await env.FILES.resumeMultipartUpload(objectKey(dropId, f.id), f.upload_id).abort().catch(() => {});

  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ prefix: `${dropId}/`, cursor });
    if (listed.objects.length) await env.FILES.delete(listed.objects.map((o) => o.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const objectKey = (dropId: string, fileId: string) => `${dropId}/${fileId}`;
const gb = (value: string) => Number(value) * 1024 ** 3;

function summarize(files: { size: number }[]) {
  return { fileCount: files.length, totalBytes: files.reduce((sum, f) => sum + f.size, 0) };
}

async function setFileStatus(env: Env, dropId: string, fileId: string, status: string) {
  await env.DB.prepare("UPDATE files SET status = ? WHERE drop_id = ? AND id = ?").bind(status, dropId, fileId).run();
}

async function ownsDrop(request: Request, drop: Drop): Promise<boolean> {
  const token = request.headers.get("x-jugaad-token");
  return !!token && (await sha256(token)) === drop.token_hash;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function randomId(length: number): string {
  // 248 is the largest multiple of 62 under 256; rejecting above it keeps every character equally likely.
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < 248 && out.length < length) out += ALPHABET[b % 62];
    }
  }
  return out;
}

function cleanName(name: string): string {
  // Strip path separators and control characters; keep unicode names intact.
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200);
  return cleaned || "file";
}

/** Single `bytes=` ranges only; anything else (multi-range, junk) falls back to the whole file. */
function parseRange(header: string | null): { offset: number; length?: number } | { suffix: number } | null {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return Number(m[2]) > 0 ? { suffix: Number(m[2]) } : null;
  const offset = Number(m[1]);
  if (!m[2]) return { offset };
  const end = Number(m[2]);
  return end >= offset ? { offset, length: end - offset + 1 } : null;
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}
