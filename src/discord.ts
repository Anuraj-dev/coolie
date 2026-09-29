import commands from "./commands.json";
import type { Drop, DropMode } from "./db";

let API = "https://discord.com/api/v10";
/** Points the REST client at a fake Discord for the local smoke test (DISCORD_API_BASE in .dev.vars). */
export function useApiBase(base: string | undefined) {
  if (base) API = base;
}

export const InteractionType = { Ping: 1, ApplicationCommand: 2, MessageComponent: 3 } as const;
export const ResponseType = { Pong: 1, ChannelMessage: 4, DeferredUpdateMessage: 6, UpdateMessage: 7 } as const;
const EPHEMERAL = 1 << 6;
// Discord refuses a DM when the user has DMs closed (50007) or shares no server with the bot
// (50278, e.g. the bot isn't in the server /coolie ran in). Both are fixed by pinging in the channel.
const DM_REFUSED = [50007, 50278];
const MENTION_EVERYONE = 1n << 17n; // also covers roles that aren't mentionable

export interface Interaction {
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  /** The bot's permissions in the channel. */
  app_permissions?: string;
  member?: Member;
  user?: DiscordUser;
  data?: {
    name?: string;
    options?: { name: string; value: string | number }[];
    custom_id?: string;
    values?: string[];
    resolved?: {
      users?: Record<string, DiscordUser>;
      members?: Record<string, { nick?: string | null }>;
      roles?: Record<string, { id: string; name: string; mentionable?: boolean }>;
    };
  };
  message?: { components?: Component[] };
}

export interface Member {
  nick?: string | null;
  user: DiscordUser;
  roles?: string[];
  /** The member's permissions in the channel; only present on interactions. */
  permissions?: string;
}

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

interface Component {
  type: number;
  components?: Component[];
  [key: string]: unknown;
}

/** Discord signs every interaction; unsigned or tampered requests must be rejected with 401. */
export async function verifyInteraction(request: Request, publicKeyHex: string): Promise<string | null> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  const body = await request.text();
  if (!signature || !timestamp) return null;
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKeyHex), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body),
    );
    return ok ? body : null;
  } catch {
    return null;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function memberName(member: { nick?: string | null } | undefined, user: DiscordUser): string {
  return member?.nick || user.global_name || user.username;
}

export function displayName(interaction: Interaction): { id: string; name: string } {
  const user = interaction.member?.user ?? interaction.user!;
  return { id: user.id, name: memberName(interaction.member, user) };
}

/**
 * Whether a channel post may ping @everyone and roles that aren't mentionable. Both the sender
 * and the bot need the permission, so Coolie never pings more than the sender could by hand.
 */
export function canMentionAll(interaction: Interaction): boolean {
  const has = (bits: string | undefined) => !!bits && (BigInt(bits) & MENTION_EVERYONE) !== 0n;
  return has(interaction.member?.permissions) && has(interaction.app_permissions);
}

export function ephemeral(content: string, components: object[] = []) {
  return Response.json({ type: ResponseType.ChannelMessage, data: { content, flags: EPHEMERAL, components } });
}

export const row = (components: object[]) => ({ type: 1, components });
export const linkButton = (label: string, url: string, emoji?: string, disabled = false) => ({
  type: 2,
  style: 5,
  label,
  url,
  disabled,
  ...(emoji ? { emoji: { name: emoji } } : {}),
});

/** The people-or-roles picker under the /coolie reply. Values survive re-renders via default_values. */
export function recipientPicker(dropId: string, mode: DropMode, selected: { id: string; type: "user" | "role" }[] = []) {
  return row([
    {
      type: 7, // mentionable select: users and roles
      custom_id: `to:${dropId}`,
      placeholder: mode === "dm" ? "Send to DMs: pick people or roles (optional)" : "Tag here: pick people or roles (optional)",
      min_values: 0,
      max_values: 25,
      default_values: selected,
    },
  ]);
}

/** Flips the drop between DM delivery and one tagged post in the channel. */
export const modeButton = (dropId: string, mode: DropMode) => ({
  type: 2,
  style: 2,
  custom_id: `mode:${dropId}`,
  ...(mode === "dm" ? { label: "Post here instead", emoji: { name: "📢" } } : { label: "Send to DMs instead", emoji: { name: "📬" } }),
});

/** The private upload link from a message's buttons, so a re-render keeps it without storing it. */
export function pickUrlFrom(components: Component[] = []): string | undefined {
  for (const r of components)
    for (const c of r.components ?? []) if (c.type === 2 && typeof c.url === "string" && c.url.includes("/s/")) return c.url;
  return undefined;
}

export interface DropProgress {
  fileCount: number;
  totalBytes: number;
  uploadedBytes: number;
  names: { name: string; size: number }[];
}

const COLORS = { uploading: 0xffd23f, ready: 0x1f8a4c, gone: 0x6b6559 };

export interface Ping {
  users: string[];
  roles: string[]; // the guild ID stands for @everyone
}

/**
 * The message for a drop, in DMs and the channel alike. Rebuilt from DB state on every change so
 * edits never drift. `ping` lists who the channel post tags: channel-mode picks, or people whose
 * DMs were closed.
 */
export function dropMessage(drop: Drop, progress: DropProgress, origin: string, ping: Ping = { users: [], roles: [] }) {
  const files = `${progress.fileCount} file${progress.fileCount === 1 ? "" : "s"} · ${formatBytes(progress.totalBytes)}`;
  const sender = escape(drop.sender_name);
  const downloadUrl = `${origin}/d/${drop.id}`;
  const art = (name: string) => ({ url: `${origin}/art/${name}.png` });
  const everyone = ping.roles.includes(drop.guild_id);
  const roles = ping.roles.filter((id) => id !== drop.guild_id);
  const base = {
    content: [...(everyone ? ["@everyone"] : []), ...roles.map((id) => `<@&${id}>`), ...ping.users.map((id) => `<@${id}>`)].join(" "),
    allowed_mentions: { parse: everyone ? ["everyone"] : [], users: ping.users, roles },
  };
  const embed = { author: { name: `${drop.sender_name} sent files with Coolie` }, footer: { text: "Coolie · big files, no Nitro" } };

  if (drop.status === "expired" || drop.status === "abandoned") {
    const why = drop.status === "expired" ? "📭 Gayab. These files expired." : "🚫 Upload cancelled.";
    return {
      ...base,
      embeds: [{ ...embed, title: `~~${files}~~`, description: why, color: COLORS.gone, thumbnail: art("coolie-rest") }],
      components: [],
    };
  }

  if (drop.status === "open") {
    const pct = progress.totalBytes ? Math.floor((progress.uploadedBytes / progress.totalBytes) * 100) : 0;
    return {
      ...base,
      embeds: [
        {
          ...embed,
          title: files,
          description:
            `**${sender}** is uploading. Coolie is on the way…\n\n` +
            `\`${bar(pct)}\` **${pct}%**\n` +
            `${formatBytes(progress.uploadedBytes)} of ${formatBytes(progress.totalBytes)}`,
          color: COLORS.uploading,
          thumbnail: art("coolie-walk"),
        },
      ],
      components: [row([linkButton("Uploading…", downloadUrl, "⏳", true)])],
    };
  }

  const expiresUnix = Math.floor((drop.expires_at ?? Date.now()) / 1000);
  const shown = progress.names.slice(0, 10).map((f) => `\`${formatBytes(f.size)}\` ${escape(f.name)}`);
  if (progress.names.length > 10) shown.push(`…and ${progress.names.length - 10} more`);
  const fields = [{ name: "Files", value: shown.join("\n").slice(0, 1024) }];
  if (drop.downloads) fields.push({ name: "Downloads", value: String(drop.downloads) });
  return {
    ...base,
    embeds: [
      {
        ...embed,
        title: files,
        url: downloadUrl,
        description: `**${sender}** sent you files. Coolie delivered.\n⏳ Gone <t:${expiresUnix}:R>`,
        color: COLORS.ready,
        thumbnail: art("coolie-wave"),
        fields,
      },
    ],
    components: [row([linkButton("Download", downloadUrl, "📥")])],
  };
}

function bar(pct: number): string {
  const filled = Math.round(pct / 10);
  return "▰".repeat(filled) + "▱".repeat(10 - filled);
}

// ─── REST ───────────────────────────────────────────────────────────────────

async function call<T>(token: string | null, method: string, path: string, body?: object): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bot ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 && attempt < 2) {
      const { retry_after } = await res.json<{ retry_after?: number }>().catch(() => ({ retry_after: undefined }));
      // Short waits only: this runs inside a request's waitUntil budget.
      if (retry_after !== undefined && retry_after < 5) {
        await new Promise((r) => setTimeout(r, retry_after * 1000));
        continue;
      }
    }
    if (!res.ok) throw new DiscordError(res.status, await res.text());
    return (res.status === 204 ? null : await res.json()) as T;
  }
}

/** Bulk-overwrites the global commands, so running it again is harmless. It also removes /jugaad. */
export async function registerCommands(applicationId: string, token: string) {
  await call(token, "PUT", `/applications/${applicationId}/commands`, commands);
  console.log("registered /coolie");
}

export async function postMessage(token: string, channelId: string, body: object): Promise<string> {
  return (await call<{ id: string }>(token, "POST", `/channels/${channelId}/messages`, body)).id;
}

export async function editMessage(token: string, channelId: string, messageId: string, body: object) {
  await call(token, "PATCH", `/channels/${channelId}/messages/${messageId}`, body);
}

export async function openDm(token: string, userId: string): Promise<string> {
  return (await call<{ id: string }>(token, "POST", "/users/@me/channels", { recipient_id: userId })).id;
}

/**
 * Needs the Server Members Intent toggled on in the Developer Portal, or Discord answers 403.
 * Friend servers fit in one page; `truncated` says a huge server was cut off at `pages` × 1000.
 */
export async function guildMembers(token: string, guildId: string, pages = 10): Promise<{ list: Member[]; truncated: boolean }> {
  const list: Member[] = [];
  let after = "0";
  for (let i = 0; i < pages; i++) {
    const batch = await call<Member[]>(token, "GET", `/guilds/${guildId}/members?limit=1000&after=${after}`);
    list.push(...batch);
    if (batch.length < 1000) return { list, truncated: false };
    after = batch[batch.length - 1].user.id;
  }
  return { list, truncated: true };
}

/** Edits the private reply an interaction token belongs to. Tokens last 15 minutes. */
export async function editReply(applicationId: string, interactionToken: string, body: object) {
  await call(null, "PATCH", `/webhooks/${applicationId}/${interactionToken}/messages/@original`, body);
}

export class DiscordError extends Error {
  readonly code: number | undefined;
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Discord API ${status}: ${body}`);
    try {
      this.code = (JSON.parse(body) as { code?: number }).code;
    } catch {
      this.code = undefined;
    }
  }
  get dmsClosed() {
    return this.code !== undefined && DM_REFUSED.includes(this.code);
  }
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

// Sender and file names are user-controlled; keep them from turning into markdown or mentions.
export function escape(text: string): string {
  return text.replace(/[\\*_~`|>@#:[\]()]/g, "\\$&");
}
