-- Phone alerts without the native app: browser web push, ntfy and Telegram.

-- Keys the server generates for itself (the VAPID key pair for web push) and its public URL,
-- remembered so queue jobs can build links. Private values are sealed (AES-GCM, see secrets.ts).
CREATE TABLE server_keys (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- A browser's push subscription. Like push_tokens, tied to the session that made it, so signing out
-- (or revoking the device) stops its notifications.
CREATE TABLE web_push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_ok INTEGER
);
CREATE INDEX idx_web_push_user ON web_push_subscriptions(user_id);

-- Where a person's alerts also go: an ntfy topic or a Telegram chat. `config` holds the topic,
-- tokens and chat id as sealed JSON; it's never returned by the API.
CREATE TABLE alert_routes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ntfy', 'telegram')),
  label TEXT NOT NULL,
  config TEXT NOT NULL,
  min_severity TEXT NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('critical', 'warning')),
  created_at INTEGER NOT NULL,
  last_ok INTEGER,
  last_error TEXT
);
CREATE INDEX idx_alert_routes_user ON alert_routes(user_id);
