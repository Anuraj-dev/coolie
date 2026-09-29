import commands from "./commands.json";
import type { Drop } from "./db";

const API = "https://discord.com/api/v10";

export const InteractionType = { Ping: 1, ApplicationCommand: 2 } as const;
export const ResponseType = { Pong: 1, ChannelMessage: 4 } as const;
const EPHEMERAL = 1 << 6;

export interface Interaction {
  type: number;
  guild_id?: string;
  channel_id?: string;
  member?: { nick?: string | null; user: DiscordUser };
  user?: DiscordUser;
  data?: { name: string; options?: { name: string; value: string | number }[] };
}

interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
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

export function displayName(interaction: Interaction): { id: string; name: string } {
  const user = interaction.member?.user ?? interaction.user!;
  return { id: user.id, name: interaction.member?.nick || user.global_name || user.username };
}

export function ephemeral(content: string, linkButton?: { label: string; url: string }) {
  return Response.json({
    type: ResponseType.ChannelMessage,
    data: {
      content,
      flags: EPHEMERAL,
      components: linkButton ? [row([{ type: 2, style: 5, ...linkButton }])] : [],
    },
  });
}

function row(components: object[]) {
  return { type: 1, components };
}

export interface DropSummary {
  fileCount: number;
  totalBytes: number;
}

/** The channel message for a drop. Rebuilt from DB state on every change so edits never drift. */
export function dropMessage(drop: Drop, summary: DropSummary, downloadUrl: string) {
  const files = `${summary.fileCount} file${summary.fileCount === 1 ? "" : "s"} · ${formatBytes(summary.totalBytes)}`;
  const forWho = drop.to_user_id ? ` for <@${drop.to_user_id}>` : "";
  const allowed_mentions = { users: drop.to_user_id ? [drop.to_user_id] : [] };

  if (drop.status === "expired") {
    return {
      content: `📭 ~~${files} from **${escape(drop.sender_name)}**~~ — gayab. This jugaad expired.`,
      components: [],
      allowed_mentions: { parse: [] },
    };
  }

  const expiresUnix = Math.floor((drop.expires_at ?? Date.now()) / 1000);
  const downloads = drop.downloads ? `\n⬇️ ${drop.downloads} download${drop.downloads === 1 ? "" : "s"}` : "";
  return {
    content:
      `🛠️ **${escape(drop.sender_name)}** did a jugaad${forWho}\n` +
      `📦 ${files}\n` +
      `⏳ Gone <t:${expiresUnix}:R>${downloads}`,
    components: [row([{ type: 2, style: 5, label: "Download", url: downloadUrl, emoji: { name: "📥" } }])],
    allowed_mentions,
  };
}

/** Bulk-overwrites the global commands, so running it again is harmless. */
export async function registerCommands(applicationId: string, token: string) {
  const res = await fetch(`${API}/applications/${applicationId}/commands`, {
    method: "PUT",
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new DiscordError(res.status, await res.text());
  console.log("registered /jugaad");
}

export async function postMessage(token: string, channelId: string, body: object): Promise<string> {
  const res = await fetch(`${API}/channels/${channelId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new DiscordError(res.status, await res.text());
  return ((await res.json()) as { id: string }).id;
}

export async function editMessage(token: string, channelId: string, messageId: string, body: object) {
  const res = await fetch(`${API}/channels/${channelId}/messages/${messageId}`, {
    method: "PATCH",
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new DiscordError(res.status, await res.text());
}

export class DiscordError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Discord API ${status}: ${body}`);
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

// Sender names are user-controlled; keep them from turning into markdown or mentions.
function escape(text: string): string {
  return text.replace(/[\\*_~`|>@#:]/g, "\\$&");
}
