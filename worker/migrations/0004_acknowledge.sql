-- Critical alerts waiting for someone to acknowledge them.
-- The cron job re-sends the push every few minutes until acked_at is set.
-- A RESOLVED alert from the same source (and key) closes them automatically.
CREATE TABLE pending_alerts (
  message_id    TEXT PRIMARY KEY,
  channel_id    TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  source_id     TEXT NOT NULL,          -- bot user id that posted it (bot:monitor:..., bot:hook:..., ...)
  alert_key     TEXT,                   -- optional dedupe key from the sender
  title         TEXT NOT NULL,
  text          TEXT NOT NULL,
  source_name   TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_notified INTEGER NOT NULL,
  repeats       INTEGER NOT NULL DEFAULT 0,
  acked_by      TEXT,                   -- user name, or 'resolved automatically'
  acked_at      INTEGER
);
CREATE INDEX idx_pending_alerts_open ON pending_alerts(acked_at, last_notified);
CREATE INDEX idx_pending_alerts_source ON pending_alerts(channel_id, source_id);
