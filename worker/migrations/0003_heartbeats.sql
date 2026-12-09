-- Heartbeat checks: a job pings /api/beat/<token> each time it runs.
-- If no ping arrives within period + grace, the channel gets a critical alert.
-- A ping to /api/beat/<token>/fail reports an explicit failure right away.
CREATE TABLE heartbeats (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  period_sec  INTEGER NOT NULL,           -- how often the job should check in
  grace_sec   INTEGER NOT NULL,           -- extra time allowed before alerting
  -- new: never pinged yet; up: on time; late: missed a check-in; failed: reported /fail
  status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'up', 'late', 'failed')),
  last_ping   INTEGER,
  last_change INTEGER,
  last_message TEXT,                      -- body sent with the last /fail ping
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_heartbeats_channel ON heartbeats(channel_id);
