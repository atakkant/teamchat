-- One-time password reset links, made by `npm run reset-owner-password` (someone with access to
-- the Cloudflare account). Only the SHA-256 of the token is stored. A link works once, for an hour.
CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
