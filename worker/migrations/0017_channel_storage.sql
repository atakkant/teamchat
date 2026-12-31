-- Where this server's channels are stored ("" = no restriction, "eu"). It's fixed the first time a
-- channel is used, because the same channel name in another jurisdiction is a different, empty
-- channel. Servers that already have accounts keep what they have.
INSERT OR IGNORE INTO server_keys (name, value, created_at)
SELECT 'channel_storage', '', 0 WHERE EXISTS (SELECT 1 FROM users);
