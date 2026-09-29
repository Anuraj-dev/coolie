import {
  bytesSentToday,
  deliveries,
  doneFiles,
  getDrop,
  getFile,
  liveFiles,
  recipients,
  type Drop,
  type DropMode,
  type Choice,
  type Recipient,
} from "./db";
import {
  DiscordError,
  InteractionType,
  canMentionAll,
  ResponseType,
  displayName,
  dropMessage,
  editMessage,
  editReply,
  ephemeral,
  escape,
  formatBytes,
  guildMembers,
  linkButton,
  memberName,
  modeButton,
  openDm,
  pickUrlFrom,
  postMessage,
  recipientPicker,
  registerCommands,
  row,
  verifyInteraction,
  useApiBase,
  type DropProgress,
  type Interaction,
  type Ping,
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
// Each DM costs up to two Discord calls inside one Worker invocation, which caps subrequests.
const MAX_RECIPIENTS = 20;
// Live progress edits go to every delivered message, so they're spaced out.
const PROGRESS_EDIT_MS = 5000;
// Discord edits one cron run may make across all drops.
const CRON_EDIT_BUDGET = 40;
// Interaction tokens expire after 15 minutes; stop using one a little before that.
const INTERACTION_TOKEN_MS = 14 * 60_000;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    useApiBase(env.DISCORD_API_BASE);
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
        if (!drop) return error(404, "Nothing here.");
        return await api(request, env, ctx, url.origin, drop, m[2] ?? "");
      }
    } catch (e) {
      console.error(e);
      return error(500, "Something broke. Try again.");
    }
    return error(404, "Not found");
  },

  async scheduled(_event, env) {
    useApiBase(env.DISCORD_API_BASE);
    await cleanup(env, env.PUBLIC_ORIGIN);
  },
} satisfies ExportedHandler<Env>;

// ─── Discord ────────────────────────────────────────────────────────────────

async function handleInteraction(request: Request, env: Env, ctx: ExecutionContext, origin: string): Promise<Response> {
  const body = await verifyInteraction(request, env.DISCORD_PUBLIC_KEY);
  if (body === null) return new Response("Bad signature", { status: 401 });
  const interaction = JSON.parse(body) as Interaction;

  // Discord sends a signed PING when the Interactions Endpoint URL is saved, which makes it the
  // natural moment to (re-)register /coolie without anyone handling the bot token by hand.
  if (interaction.type === InteractionType.Ping) {
    ctx.waitUntil(registerCommands(env.DISCORD_APPLICATION_ID, env.DISCORD_BOT_TOKEN).catch((e) => console.error(e)));
    return Response.json({ type: ResponseType.Pong });
  }
  const picker = interaction.data?.custom_id?.match(/^(to|mode):([\w-]+)$/);
  if (interaction.type === InteractionType.MessageComponent && picker)
    return pickerInput(env, ctx, interaction, origin, picker[1] as "to" | "mode", picker[2]);
  if (interaction.type !== InteractionType.ApplicationCommand || interaction.data?.name !== "coolie")
    return ephemeral("I only know `/coolie`.");

  const { guild_id, channel_id } = interaction;
  if (!guild_id || !channel_id) return ephemeral("Use `/coolie` in a server channel.");
  const allowed = env.ALLOWED_GUILD_IDS.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(guild_id)) return ephemeral("Coolie isn't enabled in this server.");

  const sender = displayName(interaction);
  const now = Date.now();
  const quota = gb(env.DAILY_QUOTA_GB);
  const used = await bytesSentToday(env.DB, sender.id, now);
  if (used >= quota)
    return ephemeral(`You've sent ${formatBytes(used)} in the last 24h — that's the limit. Thoda ruk jao.`);

  const options = Object.fromEntries((interaction.data.options ?? []).map((o) => [o.name, o.value]));
  const ttl = TTL_CHOICES.includes(Number(options.expires)) ? Number(options.expires) : DEFAULT_TTL_HOURS;

  const id = randomId(12);
  const token = randomId(32);
  await env.DB.prepare(
    `INSERT INTO drops (id, token_hash, sender_id, sender_name, guild_id, channel_id, ttl_hours, created_at,
       interaction_token, interaction_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, await sha256(token), sender.id, sender.name.slice(0, 80), guild_id, channel_id, ttl, now, interaction.token, now)
    .run();

  // The token rides in the URL fragment so it never reaches server logs or Referer headers.
  return ephemeral(pickerText("dm", ttl), [
    recipientPicker(id, "dm"),
    row([modeButton(id, "dm"), linkButton("Pick files", `${origin}/s/${id}#${token}`, "🧳")]),
  ]);
}

function pickerText(mode: DropMode, ttl: number, chosen?: string): string {
  const ask =
    mode === "dm"
      ? "**Who gets it?** Pick people or roles and Coolie carries it to their DMs. Pick nobody to post here."
      : "**Who gets it?** Coolie posts here. Pick people or roles to tag them.";
  return (
    (chosen ?? ask) +
    `\nThen tap **Pick files**. Delivery starts with the first upload; files vanish ${ttl}h after you finish.\n` +
    `-# Only you can see this. The link works for 2 hours. Don't share it; it lets anyone upload as you.`
  );
}

/** The sender's reply while they're still choosing: picker, mode switch and upload link. */
function pickerReply(drop: Drop, pickUrl: string | undefined, chosen?: string) {
  const selected = (JSON.parse(drop.picks) as Choice[]).map(({ id, type }) => ({ id, type }));
  return {
    content: pickerText(drop.mode, drop.ttl_hours, chosen),
    components: [
      recipientPicker(drop.id, drop.mode, selected),
      row([modeButton(drop.id, drop.mode), ...(pickUrl ? [linkButton("Pick files", pickUrl, "🧳")] : [])]),
    ],
    allowed_mentions: { parse: [] },
  };
}

/** The sender changed the picker or flipped the mode. */
async function pickerInput(
  env: Env,
  ctx: ExecutionContext,
  interaction: Interaction,
  origin: string,
  kind: "to" | "mode",
  dropId: string,
) {
  const drop = await getDrop(env.DB, dropId);
  const userId = interaction.member?.user.id ?? interaction.user?.id;
  if (!drop || drop.sender_id !== userId) return ephemeral("That picker isn't yours.");
  const pickUrl = pickUrlFrom(interaction.message?.components);

  // Too late to change anything: show where the drop stands in place of the stale picker, and keep
  // the fresh token so the reply can still turn into the summary when the upload finishes.
  if (drop.status !== "open" || drop.delivered_at) {
    await env.DB.prepare("UPDATE drops SET interaction_token = ?, interaction_at = ? WHERE id = ?")
      .bind(interaction.token, Date.now(), drop.id)
      .run();
    return Response.json({ type: ResponseType.UpdateMessage, data: await statusReply(env, origin, drop, pickUrl) });
  }

  const picks = kind === "to" ? picksFrom(interaction) : (JSON.parse(drop.picks) as Choice[]);
  const mode: DropMode = kind === "mode" ? (drop.mode === "dm" ? "channel" : "dm") : drop.mode;
  // Listing members can take a moment on bigger servers, so acknowledge now and edit the reply after.
  ctx.waitUntil(
    applyPick(env, origin, drop, interaction, pickUrl, picks, mode).catch(async (e) => {
      console.error(e);
      await editReply(env.DISCORD_APPLICATION_ID, interaction.token, pickerReply(drop, pickUrl, "⚠️ Couldn't read that pick. Try again.")).catch(
        () => {},
      );
    }),
  );
  return Response.json({ type: ResponseType.DeferredUpdateMessage });
}

function picksFrom(interaction: Interaction): Choice[] {
  const resolved = interaction.data?.resolved ?? {};
  const picks: Choice[] = [];
  for (const id of interaction.data?.values ?? []) {
    const role = resolved.roles?.[id];
    const user = resolved.users?.[id];
    if (role) picks.push({ id, type: "role", name: role.name, mentionable: !!role.mentionable });
    else if (user && !user.bot) picks.push({ id, type: "user", name: memberName(resolved.members?.[id], user) });
  }
  return picks;
}

/**
 * Turns the picks into recipients for the mode: DM mode expands roles to their members, channel
 * mode tags people and roles directly. Then re-renders the sender's reply.
 */
async function applyPick(
  env: Env,
  origin: string,
  drop: Drop,
  interaction: Interaction,
  pickUrl: string | undefined,
  picks: Choice[],
  mode: DropMode,
) {
  const reply = (d: Drop, chosen?: string) => editReply(env.DISCORD_APPLICATION_ID, interaction.token, pickerReply(d, pickUrl, chosen));
  const rows = new Map<string, { name: string; via: Recipient["via"] }>();
  const notes: string[] = [];
  const roles = picks.filter((p) => p.type === "role");
  for (const p of picks) if (p.type === "user") rows.set(p.id, { name: p.name, via: mode === "dm" ? "pending" : "channel" });

  if (mode === "dm") {
    if (roles.some((r) => r.id === drop.guild_id)) notes.push("@everyone is off-limits for DMs: pick people or smaller roles.");
    const roleIds = roles.map((r) => r.id).filter((id) => id !== drop.guild_id);
    if (roleIds.length) {
      let members;
      try {
        members = await guildMembers(env.DISCORD_BOT_TOKEN, drop.guild_id);
      } catch (e) {
        if (!(e instanceof DiscordError) || e.status !== 403) throw e;
        // Saving only the people would quietly turn a role send into a channel post; refuse instead.
        return reply(
          drop,
          "⚠️ **DMs to a role need Server Members Intent** turned on for the bot in the Discord Developer Portal. " +
            "Nothing changed: pick people, post here instead, or turn it on and pick again.",
        );
      }
      for (const m of members.list)
        if (!m.user.bot && m.roles?.some((r) => roleIds.includes(r))) rows.set(m.user.id, { name: memberName(m, m.user), via: "pending" });
      if (members.truncated) notes.push("This server is too big to list every role member; some may be missing.");
    }
    if (rows.size > MAX_RECIPIENTS) {
      notes.push(`Coolie carries to ${MAX_RECIPIENTS} people at most; the rest were left out.`);
      for (const id of [...rows.keys()].slice(MAX_RECIPIENTS)) rows.delete(id);
    }
  } else {
    const all = canMentionAll(interaction);
    for (const r of roles) {
      const everyone = r.id === drop.guild_id;
      if (all || (!everyone && r.mentionable)) rows.set(r.id, { name: everyone ? "everyone" : r.name, via: "role" });
      else notes.push(`Can't tag @${escape(everyone ? "everyone" : r.name)}: you and Coolie both need permission to mention it.`);
    }
  }

  // One transaction, every statement guarded on delivery not having started: the first upload's
  // claim either happens before (nothing changes) or after (delivery reads the new list).
  const notDelivered = "EXISTS (SELECT 1 FROM drops WHERE id = ?1 AND delivered_at IS NULL)";
  const results = await env.DB.batch([
    env.DB.prepare(`DELETE FROM recipients WHERE drop_id = ?1 AND ${notDelivered}`).bind(drop.id),
    ...[...rows].map(([id, { name, via }]) =>
      env.DB.prepare(`INSERT INTO recipients (drop_id, user_id, name, via) SELECT ?1, ?2, ?3, ?4 WHERE ${notDelivered}`).bind(
        drop.id,
        id,
        name.slice(0, 80),
        via,
      ),
    ),
    env.DB.prepare(
      `UPDATE drops SET mode = ?2, picks = ?3, interaction_token = ?4, interaction_at = ?5
       WHERE id = ?1 AND delivered_at IS NULL RETURNING *`,
    ).bind(drop.id, mode, JSON.stringify(picks), interaction.token, Date.now()),
  ]);
  const updated = results[results.length - 1].results[0] as Drop | undefined;
  if (!updated) {
    // The first upload won the race; show the delivery state instead of a picker that does nothing.
    const now = (await getDrop(env.DB, drop.id))!;
    return editReply(env.DISCORD_APPLICATION_ID, interaction.token, await statusReply(env, origin, now, pickUrl));
  }

  const names = (via: Recipient["via"]) => [...rows.values()].filter((r) => r.via === via).map((r) => escape(r.name));
  let chosen: string;
  if (mode === "dm")
    chosen = rows.size
      ? `📬 **Delivering to ${rows.size} DM${rows.size === 1 ? "" : "s"}:** ${names("pending").join(", ")}`
      : "📢 **No one picked:** Coolie posts in this channel.";
  else {
    const tags = [...names("role").map((n) => `@${n}`), ...names("channel")];
    chosen = tags.length ? `📢 **Posting here, tagging:** ${tags.join(", ")}` : "📢 **Posting here** without tagging anyone.";
  }
  await reply(updated, [chosen, ...notes.map((n) => `-# ${n}`)].join("\n"));
}

// ─── Delivery and live messages ─────────────────────────────────────────────

// DMs per invocation: two Discord calls each, plus live edits, stays under the free plan's
// 50-subrequest cap and well inside waitUntil's 30 s. Later requests pick up the rest.
const DELIVERY_BATCH = 10;

/**
 * Sends the drop to the next batch of picked people's DMs. Once everyone is settled, posts one
 * channel message: the tagged post in channel mode, a ping for whoever has DMs closed, or a plain
 * post when nobody was picked. Then reports privately to the sender. Safe to call from any
 * request: each person and the channel post are claimed atomically, so nothing is sent twice.
 * Only sender requests call this, so `pickUrl` (their upload link) is always at hand.
 */
async function deliverPending(env: Env, origin: string, dropId: string, pickUrl: string) {
  const token = env.DISCORD_BOT_TOKEN;
  const snapshot = async () => {
    const drop = (await getDrop(env.DB, dropId))!;
    return { drop, progress: progressOf(await liveFiles(env.DB, dropId)) };
  };
  const { drop, progress } = await snapshot();
  let posted = false;

  const { results: batch } = await env.DB.prepare(
    `UPDATE recipients SET via = 'sending' WHERE rowid IN
       (SELECT rowid FROM recipients WHERE drop_id = ? AND via = 'pending' ORDER BY rowid LIMIT ?)
     RETURNING user_id`,
  )
    .bind(dropId, DELIVERY_BATCH)
    .all<{ user_id: string }>();
  for (const { user_id } of batch) {
    let via: "dm" | "closed" | "failed";
    let sent: { channelId: string; messageId: string } | null = null;
    try {
      const channelId = await dmChannel(env, user_id);
      sent = { channelId, messageId: await postMessage(token, channelId, dropMessage(drop, progress, origin)) };
      via = "dm";
    } catch (e) {
      // Only closed DMs fall back to the channel; an outage must not turn a private send public.
      via = e instanceof DiscordError && e.dmsClosed ? "closed" : "failed";
      if (via === "failed") console.error(e);
    }
    if (sent) {
      posted = true;
      await recordDelivery(env, dropId, sent.channelId, sent.messageId).catch((e) => console.error(e));
    }
    await env.DB.prepare("UPDATE recipients SET via = ? WHERE drop_id = ? AND user_id = ?").bind(via, dropId, user_id).run();
  }

  const unsettled = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM recipients WHERE drop_id = ? AND via IN ('pending', 'sending')",
  )
    .bind(dropId)
    .first<number>("n");
  if (unsettled) return;

  // Claim the channel post: people with closed DMs flip to 'channel' exactly once.
  const { results: closed } = await env.DB.prepare(
    "UPDATE recipients SET via = 'channel' WHERE drop_id = ? AND via = 'closed' RETURNING user_id",
  )
    .bind(dropId)
    .all<{ user_id: string }>();
  const people = await recipients(env.DB, dropId);
  const channelClaimed =
    (closed.length > 0 || drop.mode === "channel" || !people.length) &&
    (await env.DB.prepare("UPDATE drops SET channel_claimed_at = ? WHERE id = ? AND channel_claimed_at IS NULL")
      .bind(Date.now(), dropId)
      .run()).meta.changes > 0;
  if (channelClaimed) {
    const ping = pingOf(people);
    try {
      const messageId = await postMessage(token, drop.channel_id, dropMessage(drop, progress, origin, ping));
      await recordDelivery(env, dropId, drop.channel_id, messageId);
      posted = true;
    } catch (e) {
      console.error(e);
      if (ping.users.length)
        await env.DB.prepare(
          `UPDATE recipients SET via = 'failed' WHERE drop_id = ? AND user_id IN (${ping.users.map(() => "?").join(",")})`,
        )
          .bind(dropId, ...ping.users)
          .run();
    }
  }

  // Only the call that settled delivery reports; later progress ticks pass through here too.
  if (batch.length || channelClaimed) await reportToSender(env, origin, dropId, pickUrl);

  // Uploads kept going while we delivered; bring the new messages up to date if the drop moved on.
  const now = await snapshot();
  if (posted && (now.drop.status !== drop.status || now.progress.uploadedBytes !== progress.uploadedBytes))
    await refreshMessages(env, origin, now.drop);
}

async function dmChannel(env: Env, userId: string): Promise<string> {
  const cached = await env.DB.prepare("SELECT channel_id FROM dm_channels WHERE user_id = ?")
    .bind(userId)
    .first<string>("channel_id");
  if (cached) return cached;
  const channelId = await openDm(env.DISCORD_BOT_TOKEN, userId);
  await env.DB.prepare("INSERT OR REPLACE INTO dm_channels (user_id, channel_id) VALUES (?, ?)").bind(userId, channelId).run();
  return channelId;
}

async function recordDelivery(env: Env, dropId: string, channelId: string, messageId: string) {
  await env.DB.prepare("INSERT OR REPLACE INTO deliveries (drop_id, channel_id, message_id) VALUES (?, ?, ?)")
    .bind(dropId, channelId, messageId)
    .run();
}

/** Who the channel post tags: channel-mode picks and people whose DMs were closed. */
const pingOf = (people: Recipient[]): Ping => ({
  users: people.filter((p) => p.via === "channel").map((p) => p.user_id),
  roles: people.filter((p) => p.via === "role").map((p) => p.user_id),
});

/**
 * The sender's reply once delivery has started: a report plus the upload link while uploading,
 * then a summary with just the Download button once finished. Nothing left to pick either way.
 */
async function statusReply(env: Env, origin: string, drop: Drop, pickUrl: string | undefined) {
  const people = await recipients(env.DB, drop.id);
  const sent = await deliveries(env.DB, drop.id);
  const by = (via: string) => people.filter((p) => p.via === via).map((p) => escape(p.name));
  const lines = [];
  if (drop.mode === "channel") {
    const tags = [...by("role").map((n) => `@${n}`), ...by("channel")];
    lines.push(
      sent.length
        ? `📢 Posted here${tags.length ? `, tagging ${tags.join(", ")}` : ""}.`
        : "⚠️ Couldn't post in the channel. Share the link yourself.",
    );
  } else {
    if (by("dm").length) lines.push(`📬 In DMs: ${by("dm").join(", ")}`);
    if (by("channel").length) lines.push(`📢 DMs closed, pinged in the channel: ${by("channel").join(", ")}`);
    if (by("failed").length) lines.push(`⚠️ Couldn't reach: ${by("failed").join(", ")}. Share the link yourself.`);
    if (by("pending").length || by("sending").length) lines.push("⏳ Still delivering to the rest.");
    if (!people.length) lines.push(sent.length ? "📢 Posted in the channel." : "⚠️ Couldn't post in the channel.");
  }
  const footer = "-# Only you can see this.";

  if (drop.status === "ready") {
    const gone = Math.floor((drop.expires_at ?? Date.now()) / 1000);
    return {
      content: [`✅ **Delivered.** Files vanish <t:${gone}:R>.`, ...lines, footer].join("\n"),
      components: [row([linkButton("Download", `${origin}/d/${drop.id}`, "📥")])],
      allowed_mentions: { parse: [] },
    };
  }
  if (drop.status !== "open")
    return {
      content: `${drop.status === "expired" ? "📭 These files expired." : "🚫 Upload cancelled: the link ran out."}\n${footer}`,
      components: [],
      allowed_mentions: { parse: [] },
    };
  return {
    // The Pick files link stays so the upload can resume if its tab gets closed.
    content: ["**Coolie is on the way.** Upload progress shows live in the message.", ...lines, footer].join("\n"),
    components: pickUrl ? [row([linkButton("Pick files", pickUrl, "🧳")])] : [],
    allowed_mentions: { parse: [] },
  };
}

/** Edits the sender's /coolie reply to the drop's current state while its interaction token still works. */
async function reportToSender(env: Env, origin: string, dropId: string, pickUrl: string) {
  let drop = await getDrop(env.DB, dropId);
  // Finishing can land while an "on the way" edit is in flight; if the status moved, edit once more.
  for (let i = 0; drop && i < 2; i++) {
    const token = drop.interaction_token;
    if (!token || !drop.interaction_at || drop.interaction_at + INTERACTION_TOKEN_MS < Date.now()) return;
    await editReply(env.DISCORD_APPLICATION_ID, token, await statusReply(env, origin, drop, pickUrl)).catch((e) => console.error(e));
    const fresh = await getDrop(env.DB, dropId);
    if (fresh?.status === drop.status) return;
    drop = fresh;
  }
}

/** Re-renders every Discord message for a drop from current DB state. */
async function refreshMessages(env: Env, origin: string, drop: Drop) {
  const sent = await deliveries(env.DB, drop.id);
  if (!sent.length) return;
  const progress = progressOf(await liveFiles(env.DB, drop.id));
  const ping = pingOf(await recipients(env.DB, drop.id));
  await Promise.all(
    sent.map((d) =>
      editMessage(
        env.DISCORD_BOT_TOKEN,
        d.channel_id,
        d.message_id,
        dropMessage(drop, progress, origin, d.channel_id === drop.channel_id ? ping : undefined),
      ).catch((e) => console.error(e)),
    ),
  );
}

/**
 * Live progress, at most once per PROGRESS_EDIT_MS per drop; `force` for milestones like a
 * finished file. Also carries on any delivery batches still waiting. Stops once the drop is
 * finished, so a late progress edit can't overwrite the Download button.
 */
async function progressTick(env: Env, ctx: ExecutionContext, origin: string, dropId: string, pickUrl: string, force = false) {
  const now = Date.now();
  const claimed = await env.DB.prepare(
    `UPDATE drops SET progress_at = ? WHERE id = ? AND status = 'open' AND delivered_at IS NOT NULL
       AND (? OR progress_at < ?) RETURNING *`,
  )
    .bind(now, dropId, force ? 1 : 0, now - PROGRESS_EDIT_MS)
    .first<Drop>();
  if (!claimed) return;
  ctx.waitUntil(
    (async () => {
      await deliverPending(env, origin, dropId, pickUrl);
      const fresh = await getDrop(env.DB, dropId);
      if (fresh?.status === "open") await refreshMessages(env, origin, fresh);
    })().catch((e) => console.error(e)),
  );
}

function progressOf(files: { name: string; size: number; uploaded: number; status: string }[]): DropProgress {
  return {
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    uploadedBytes: files.reduce((sum, f) => sum + (f.status === "done" ? f.size : Math.min(f.uploaded, f.size)), 0),
    names: files.map((f) => ({ name: f.name, size: f.size })),
  };
}

// ─── Upload API (sender) and drop info (both) ───────────────────────────────

async function api(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  origin: string,
  drop: Drop,
  rest: string,
): Promise<Response> {
  const method = request.method;
  const isSender = await ownsDrop(request, drop);
  const now = Date.now();
  let m: RegExpMatchArray | null;

  // A wrong token is a broken sender link, not a friend's view; say so instead of answering publicly.
  if (!isSender && request.headers.has("x-coolie-token")) return error(403, "This link doesn't work. Run /coolie again.");
  if (rest === "" && method === "GET") return dropInfo(env, origin, drop, isSender, now);

  // Everything below mutates an open drop and is sender-only.
  if (!isSender) return error(403, "This link isn't yours.");
  const pickUrl = `${origin}/s/${drop.id}#${request.headers.get("x-coolie-token")}`;
  if (drop.status !== "open") return error(409, "These files were already sent.");
  if (drop.created_at + UPLOAD_WINDOW_MS < now) return error(410, "This upload link expired. Run /coolie again.");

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
    if ((count ?? 0) >= MAX_FILES_PER_DROP) return error(413, `Max ${MAX_FILES_PER_DROP} files per send.`);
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
    // The first file sets Coolie off: recipients see the message (and its live progress) right away.
    const claimed = await env.DB.prepare("UPDATE drops SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL")
      .bind(now, drop.id)
      .run();
    if (claimed.meta.changes) ctx.waitUntil(deliverPending(env, origin, drop.id, pickUrl).catch((e) => console.error(e)));
    else await progressTick(env, ctx, origin, drop.id, pickUrl, true);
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
      await progressTick(env, ctx, origin, drop.id, pickUrl, true);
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
      // A retried part can count twice; progress is clamped to the file size and reset on completion.
      await env.DB.prepare("UPDATE files SET uploaded = MIN(size, uploaded + ?) WHERE drop_id = ? AND id = ?")
        .bind(length, drop.id, file.id)
        .run();
      await progressTick(env, ctx, origin, drop.id, pickUrl);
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
      await env.DB.prepare("UPDATE files SET status = 'done', uploaded = size WHERE drop_id = ? AND id = ?")
        .bind(drop.id, file.id)
        .run();
      await progressTick(env, ctx, origin, drop.id, pickUrl, true);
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
    // The status guard makes a double-tap or retry finish only once.
    const claimed = await env.DB.prepare(
      "UPDATE drops SET status = 'ready', expires_at = ? WHERE id = ? AND status = 'open' RETURNING *",
    )
      .bind(expiresAt, drop.id)
      .first<Drop>();
    if (!claimed) return error(409, "These files were already sent.");

    // Drops opened before delivery-at-first-upload existed have nothing delivered yet.
    if (!claimed.delivered_at) await env.DB.prepare("UPDATE drops SET delivered_at = ? WHERE id = ?").bind(now, drop.id).run();
    // Existing messages flip to Download first; people still waiting in the queue get the ready version.
    await refreshMessages(env, origin, claimed);
    await deliverPending(env, origin, drop.id, pickUrl).catch((e) => console.error(e));
    const report = await settledReport(env, claimed);
    // Delivery has settled, so this is the last word: the sender's reply becomes the summary.
    ctx.waitUntil(reportToSender(env, origin, drop.id, pickUrl));
    return Response.json({ url: `${origin}/d/${drop.id}`, expiresAt, ...report });
  }

  return error(404, "Not found");
}

/** Who got the drop and how, for the sender's page. `posted` is false only if nothing reached Discord. */
async function deliveryReport(env: Env, drop: Drop) {
  const people = await recipients(env.DB, drop.id);
  const sent = await deliveries(env.DB, drop.id);
  // The page only needs where each person ended up; in-between states read as still pending.
  const shown = (via: string) => (via === "sending" || via === "closed" ? "pending" : via);
  return { mode: drop.mode, recipients: people.map((p) => ({ name: p.name, via: shown(p.via) })), posted: sent.length > 0 };
}

/** With small files, finishing can beat the delivery that the first upload started; give it a moment. */
async function settledReport(env: Env, drop: Drop) {
  for (let i = 0; i < 16; i++) {
    const report = await deliveryReport(env, drop);
    if (report.posted && !report.recipients.some((p) => p.via === "pending")) return report;
    await new Promise((r) => setTimeout(r, 500));
  }
  return deliveryReport(env, drop);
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
      ...(await deliveryReport(env, drop)),
    });
  }

  if (drop.status === "open" && drop.delivered_at) {
    const progress = progressOf(await liveFiles(env.DB, drop.id));
    return Response.json(
      { ...base, status: "uploading", fileCount: progress.fileCount, totalBytes: progress.totalBytes, uploadedBytes: progress.uploadedBytes },
      { status: 202 },
    );
  }
  if (drop.status !== "ready") return error(404, "These files haven't been sent yet.");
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
    return new Response("📭 Gayab. These files expired or never existed.", { status: 410 });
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
  if (drop) await refreshMessages(env, origin, drop);
}

// ─── Cleanup (cron) ─────────────────────────────────────────────────────────

async function cleanup(env: Env, origin: string) {
  const now = Date.now();
  const expired = await env.DB.prepare("SELECT * FROM drops WHERE status = 'ready' AND expires_at <= ? LIMIT 50")
    .bind(now)
    .all<Drop>();
  // Every delivered message costs an edit; keep one run under the free plan's subrequest cap.
  // Expiry is already enforced on download, so leftovers just wait for the next run.
  let edits = CRON_EDIT_BUDGET;
  for (const drop of expired.results) {
    const count = (await deliveries(env.DB, drop.id)).length;
    if (count > edits && edits < CRON_EDIT_BUDGET) break;
    edits -= count;
    await deleteDropFiles(env, drop.id);
    await env.DB.prepare("UPDATE drops SET status = 'expired' WHERE id = ?").bind(drop.id).run();
    await refreshMessages(env, origin, { ...drop, status: "expired" });
  }

  const abandoned = await env.DB.prepare("SELECT * FROM drops WHERE status = 'open' AND created_at <= ? LIMIT 50")
    .bind(now - UPLOAD_WINDOW_MS)
    .all<Drop>();
  for (const drop of abandoned.results) {
    const count = (await deliveries(env.DB, drop.id)).length;
    if (count > edits && edits < CRON_EDIT_BUDGET) break;
    edits -= count;
    await deleteDropFiles(env, drop.id);
    await env.DB.prepare("UPDATE drops SET status = 'abandoned' WHERE id = ?").bind(drop.id).run();
    await refreshMessages(env, origin, { ...drop, status: "abandoned" });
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

async function setFileStatus(env: Env, dropId: string, fileId: string, status: string) {
  await env.DB.prepare("UPDATE files SET status = ? WHERE drop_id = ? AND id = ?").bind(status, dropId, fileId).run();
}

async function ownsDrop(request: Request, drop: Drop): Promise<boolean> {
  const token = request.headers.get("x-coolie-token");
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
