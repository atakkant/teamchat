-- Two-step sign-in (a code from an authenticator app after the password). The secret is sealed with
-- a key derived from JWT_SECRET (see secrets.ts). enabled_at stays NULL until the first code is
-- confirmed. last_step is the newest 30-second step used, so a code can't be used twice.
CREATE TABLE two_step (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret TEXT NOT NULL,
  enabled_at INTEGER,
  last_step INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Single-use codes for when the phone is lost. Only their SHA-256 is stored.
CREATE TABLE two_step_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  PRIMARY KEY (user_id, code_hash)
);

-- Set by `npm run reset-owner-password -- --turn-off-two-step`: using the link also turns it off.
ALTER TABLE password_resets ADD COLUMN clear_two_step INTEGER NOT NULL DEFAULT 0;
