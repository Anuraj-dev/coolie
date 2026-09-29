-- The sender picks where Coolie delivers: 'dm' (each picked person's DMs) or 'channel' (one post
-- in the /coolie channel tagging the picked people and roles).
ALTER TABLE drops ADD COLUMN mode TEXT NOT NULL DEFAULT 'dm';
-- The picker's raw selection as JSON [{id, type, name, mentionable?}], so switching mode can
-- rebuild the recipients without asking the sender to pick again.
ALTER TABLE drops ADD COLUMN picks TEXT NOT NULL DEFAULT '[]';
-- Channel mode also stores tagged roles in recipients: user_id holds the role ID, via = 'role'.
