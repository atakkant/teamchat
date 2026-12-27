-- An incident that fires again after a quiet period, or that keeps firing unacknowledged, notifies
-- again. The alert that causes that is decided inside the same statement that counts it, so two
-- alerts arriving together can't both notify (or both think the other one will).
ALTER TABLE incidents ADD COLUMN notified_at INTEGER;      -- when a message about it was last posted (NULL: before this migration, see opened_at)
ALTER TABLE incidents ADD COLUMN notify TEXT;              -- a message is due: opened | escalated | recurred | still_firing
ALTER TABLE incidents ADD COLUMN notify_severity TEXT;     -- the severity it's posted with
ALTER TABLE incidents ADD COLUMN notify_id TEXT;           -- the id of that message; the alert that chose it posts it
-- Finds webhook incidents to resolve automatically.
CREATE INDEX idx_incidents_unresolved ON incidents(source_type, last_alert_at) WHERE status != 'resolved';
