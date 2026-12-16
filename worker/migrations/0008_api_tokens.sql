-- Long-lived API tokens for coding agents and scripts. Each belongs to one workspace, can only reach
-- the channels listed when it was created, and only does what its scopes allow. Only a SHA-256 hash
-- of the token is stored; it is shown once when created.
CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL,          -- space-separated, e.g. "incidents:read monitors:read"
  channel_ids  TEXT NOT NULL,          -- JSON array of channel ids the token may see
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  last_used    INTEGER,
  expires_at   INTEGER,                -- NULL: never expires
  revoked_at   INTEGER
);
CREATE INDEX idx_api_tokens_workspace ON api_tokens(workspace_id);
