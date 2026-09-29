export type DropStatus = "open" | "ready" | "expired" | "abandoned";
export type DropMode = "dm" | "channel";

/** One entry of the sender's people-or-roles picker, kept so a mode switch can rebuild recipients. */
export interface Choice {
  id: string;
  type: "user" | "role";
  name: string;
  mentionable?: boolean;
}

export interface Drop {
  id: string;
  token_hash: string;
  status: DropStatus;
  sender_id: string;
  sender_name: string;
  guild_id: string;
  channel_id: string;
  ttl_hours: number;
  created_at: number;
  expires_at: number | null;
  message_id: string | null;
  downloads: number;
  delivered_at: number | null;
  progress_at: number;
  channel_claimed_at: number | null;
  interaction_token: string | null;
  interaction_at: number | null;
  mode: DropMode;
  picks: string; // JSON Choice[]
}

export interface FileRow {
  drop_id: string;
  id: string;
  name: string;
  size: number;
  type: string;
  upload_id: string;
  status: "uploading" | "done" | "aborted";
  created_at: number;
  uploaded: number;
}

export interface Recipient {
  user_id: string;
  name: string;
  // 'role' rows are channel-mode role tags: user_id holds the role ID.
  via: "pending" | "sending" | "dm" | "closed" | "channel" | "failed" | "role";
}

export interface Delivery {
  channel_id: string;
  message_id: string;
}

export const getDrop = (db: D1Database, id: string) =>
  db.prepare("SELECT * FROM drops WHERE id = ?").bind(id).first<Drop>();

export const getFile = (db: D1Database, dropId: string, fileId: string) =>
  db.prepare("SELECT * FROM files WHERE drop_id = ? AND id = ?").bind(dropId, fileId).first<FileRow>();

export async function doneFiles(db: D1Database, dropId: string): Promise<FileRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM files WHERE drop_id = ? AND status = 'done' ORDER BY created_at")
    .bind(dropId)
    .all<FileRow>();
  return results;
}

/** Files still uploading or done: what the live Discord message counts. */
export async function liveFiles(db: D1Database, dropId: string): Promise<FileRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM files WHERE drop_id = ? AND status != 'aborted' ORDER BY created_at")
    .bind(dropId)
    .all<FileRow>();
  return results;
}

export async function recipients(db: D1Database, dropId: string): Promise<Recipient[]> {
  const { results } = await db
    .prepare("SELECT user_id, name, via FROM recipients WHERE drop_id = ? ORDER BY rowid")
    .bind(dropId)
    .all<Recipient>();
  return results;
}

export async function deliveries(db: D1Database, dropId: string): Promise<Delivery[]> {
  const { results } = await db
    .prepare("SELECT channel_id, message_id FROM deliveries WHERE drop_id = ?")
    .bind(dropId)
    .all<Delivery>();
  return results;
}

/** Bytes a sender has claimed in the last 24h, counting in-flight uploads so parallel drops can't dodge the quota. */
export async function bytesSentToday(db: D1Database, senderId: string, now: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(f.size), 0) AS total FROM files f JOIN drops d ON d.id = f.drop_id
       WHERE d.sender_id = ? AND f.status != 'aborted' AND f.created_at > ?`,
    )
    .bind(senderId, now - 24 * 3600_000)
    .first<{ total: number }>();
  return row?.total ?? 0;
}
