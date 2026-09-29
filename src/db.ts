export type DropStatus = "open" | "ready" | "expired" | "abandoned";

export interface Drop {
  id: string;
  token_hash: string;
  status: DropStatus;
  sender_id: string;
  sender_name: string;
  guild_id: string;
  channel_id: string;
  to_user_id: string | null;
  ttl_hours: number;
  created_at: number;
  expires_at: number | null;
  message_id: string | null;
  downloads: number;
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
