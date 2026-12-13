-- Push tokens belong to the session that registered them: signing that session out stops its pushes,
-- and another account can't take over a device that is still signed in.
ALTER TABLE push_tokens ADD COLUMN session_id TEXT;
CREATE INDEX idx_push_tokens_session ON push_tokens(session_id);
