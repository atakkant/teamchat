CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

-- kind: 'public' (anyone can join), 'private' (invite only), 'dm' (two people)
CREATE TABLE channels (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('public', 'private', 'dm')),
  dm_key     TEXT UNIQUE,            -- "<userA>:<userB>" sorted, for DMs only
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE memberships (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships(user_id);

-- Expo push tokens (one user can have several devices)
CREATE TABLE push_tokens (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform   TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_push_tokens_user ON push_tokens(user_id);

INSERT INTO channels (id, name, kind, created_by, created_at)
VALUES ('general', 'general', 'public', 'system', 0);
