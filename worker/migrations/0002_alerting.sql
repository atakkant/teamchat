-- 'mentions': push only for @mentions (normal channels). 'all': push every message (alert channels).
ALTER TABLE channels ADD COLUMN notify TEXT NOT NULL DEFAULT 'mentions';

-- Incoming webhooks: external systems POST alerts to /api/hooks/<token>.
-- Only a SHA-256 hash of the token is stored; the URL is shown once when created.
CREATE TABLE webhooks (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used  INTEGER
);
CREATE INDEX idx_webhooks_channel ON webhooks(channel_id);

-- Uptime monitors, checked every minute by the Worker's cron trigger.
CREATE TABLE monitors (
  id            TEXT PRIMARY KEY,
  channel_id    TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  url           TEXT NOT NULL,
  keyword       TEXT,                      -- optional text the response body must contain
  status        TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'up', 'down')),
  fail_count    INTEGER NOT NULL DEFAULT 0,
  last_checked  INTEGER,
  last_change   INTEGER,
  last_error    TEXT,
  last_latency  INTEGER,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_monitors_channel ON monitors(channel_id);
