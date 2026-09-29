-- A drop is one /jugaad: a batch of files sent to one Discord channel.
CREATE TABLE drops (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL,              -- SHA-256 of the sender's private upload token
  status       TEXT NOT NULL DEFAULT 'open', -- open | ready | expired | abandoned
  sender_id    TEXT NOT NULL,
  sender_name  TEXT NOT NULL,
  guild_id     TEXT NOT NULL,
  channel_id   TEXT NOT NULL,
  to_user_id   TEXT,
  ttl_hours    INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,           -- ms epoch
  expires_at   INTEGER,                    -- ms epoch, set when the drop is posted
  message_id   TEXT,
  downloads    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX drops_status_expires ON drops (status, expires_at);
CREATE INDEX drops_status_created ON drops (status, created_at);
CREATE INDEX drops_sender_created ON drops (sender_id, created_at);

CREATE TABLE files (
  drop_id     TEXT NOT NULL REFERENCES drops (id),
  id          TEXT NOT NULL,
  name        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  type        TEXT NOT NULL,
  upload_id   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'uploading', -- uploading | done | aborted
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (drop_id, id)
);
