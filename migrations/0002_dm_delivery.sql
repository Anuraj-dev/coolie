-- Drops are now delivered as soon as the first file starts uploading, to the picked people's DMs
-- (or the channel), and every delivered message is edited live with upload progress.
ALTER TABLE drops ADD COLUMN delivered_at INTEGER;             -- ms epoch; claims the one-time delivery
ALTER TABLE drops ADD COLUMN progress_at INTEGER NOT NULL DEFAULT 0; -- last live-progress edit, for throttling
ALTER TABLE drops ADD COLUMN channel_claimed_at INTEGER;       -- claims the single channel message
-- Latest interaction token, valid 15 minutes: lets the bot edit the sender's private reply with a
-- delivery report. It can only touch that one ephemeral message.
ALTER TABLE drops ADD COLUMN interaction_token TEXT;
ALTER TABLE drops ADD COLUMN interaction_at INTEGER;

ALTER TABLE files ADD COLUMN uploaded INTEGER NOT NULL DEFAULT 0; -- bytes received so far

-- People the sender picked (roles already expanded). No rows = post in the channel.
CREATE TABLE recipients (
  drop_id  TEXT NOT NULL REFERENCES drops (id),
  user_id  TEXT NOT NULL,
  name     TEXT NOT NULL,
  -- pending → sending → dm | closed (DMs off; waits for the channel post) → channel | failed
  via      TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (drop_id, user_id)
);
-- Uploads already open under the old /jugaad to:@user flow keep their recipient.
INSERT INTO recipients (drop_id, user_id, name)
  SELECT id, to_user_id, 'your friend' FROM drops WHERE status = 'open' AND to_user_id IS NOT NULL;

-- Every Discord message showing a drop: one per DM plus at most one channel message.
CREATE TABLE deliveries (
  drop_id     TEXT NOT NULL REFERENCES drops (id),
  channel_id  TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  PRIMARY KEY (drop_id, channel_id)
);
INSERT INTO deliveries (drop_id, channel_id, message_id)
  SELECT id, channel_id, message_id FROM drops WHERE message_id IS NOT NULL;

-- A user's DM channel with the bot never changes; caching it saves a request per recipient.
CREATE TABLE dm_channels (
  user_id     TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL
);
