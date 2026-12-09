-- Workspaces (teams). Every channel belongs to one; people can be in several.
CREATE TABLE workspaces (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  general_channel_id TEXT NOT NULL,       -- everyone who joins the workspace is added here
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL
);

-- owner: everything, incl. promoting admins. admin: invites, members, alert settings and integrations.
-- member: chat, acknowledge alerts, create channels.
CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  joined_at    INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX idx_workspace_members_user ON workspace_members(user_id);

ALTER TABLE channels ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
CREATE INDEX idx_channels_workspace ON channels(workspace_id);

-- Everything that exists today becomes the first workspace. The earliest account owns it.
INSERT INTO workspaces (id, name, general_channel_id, created_by, created_at)
VALUES ('default', 'TeamChat', 'general', COALESCE((SELECT id FROM users ORDER BY created_at LIMIT 1), 'system'), 0);
INSERT INTO workspace_members (workspace_id, user_id, role, joined_at)
SELECT 'default', id,
       CASE WHEN id = (SELECT id FROM users ORDER BY created_at LIMIT 1) THEN 'owner' ELSE 'member' END,
       created_at
FROM users;
UPDATE channels SET workspace_id = 'default';
-- DM keys are now per workspace: "<workspace>:<userA>:<userB>".
UPDATE channels SET dm_key = 'default:' || dm_key WHERE dm_key IS NOT NULL;

-- Invite-only signup. Only a SHA-256 hash of the code is stored; the link is shown once.
CREATE TABLE invites (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  max_uses     INTEGER NOT NULL,
  uses         INTEGER NOT NULL DEFAULT 0,
  revoked_at   INTEGER
);
CREATE INDEX idx_invites_workspace ON invites(workspace_id);

-- Login sessions. The token is random and only its hash is stored, so a session can be
-- revoked (sign out, sign out everywhere, removed from the team) and expires when idle.
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device     TEXT,                        -- shortened User-Agent, to recognise sessions in the list
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- Fixed-window counters for rate limits and AI quotas. Rows are deleted after expires_at.
CREATE TABLE rate_limits (
  key        TEXT PRIMARY KEY,           -- e.g. "ai:user:<id>:day:2026-12-07"
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_rate_limits_expires ON rate_limits(expires_at);
