-- Incidents: a critical or warning alert opens one. Repeats of the same alert (same channel, source
-- and key) are folded into it instead of posting again, and a RESOLVED alert closes it. The alert
-- message in the channel is the incident's card. On-call rotations could later add an assignee here.
CREATE TABLE incidents (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  channel_id    TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  source_id     TEXT NOT NULL,           -- bot user id of the sender: bot:hook:<id>, bot:monitor:<id>, bot:beat:<id>
  source_type   TEXT NOT NULL,           -- webhook | monitor | heartbeat | other
  source_ref    TEXT,                    -- the webhook, monitor or heartbeat id
  source_name   TEXT NOT NULL,
  group_key     TEXT NOT NULL DEFAULT '',-- the sender's dedupe key, '' when it sent none
  title         TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('critical', 'warning')),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  message_id    TEXT,                    -- the alert message that shows the incident card
  alert_count   INTEGER NOT NULL DEFAULT 1,
  opened_at     INTEGER NOT NULL,
  last_alert_at INTEGER NOT NULL,
  acked_at      INTEGER,
  acked_by      TEXT,
  resolved_at   INTEGER,
  resolved_by   TEXT,
  triage_state  TEXT                     -- NULL, queued, done, skipped, failed (AI first response)
);
-- At most one unresolved incident per channel, source and key: repeats fold into it atomically.
CREATE UNIQUE INDEX idx_incidents_open_group ON incidents(channel_id, source_id, group_key) WHERE status != 'resolved';
CREATE INDEX idx_incidents_channel ON incidents(channel_id, opened_at);
CREATE INDEX idx_incidents_workspace ON incidents(workspace_id, status);

CREATE TABLE incident_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  at          INTEGER NOT NULL,
  type        TEXT NOT NULL,             -- alert | repeat | escalated | ack | update | triage | resolve
  actor       TEXT,                      -- who: a person's name, "Agent (name)", the source name, or the AI's name
  text        TEXT,
  data        TEXT                       -- JSON: redacted payload, monitor evidence, message id
);
CREATE INDEX idx_incident_events ON incident_events(incident_id, id);

-- Reminders know their incident, so acknowledging or resolving the incident stops all of them.
ALTER TABLE pending_alerts ADD COLUMN incident_id TEXT;
CREATE INDEX idx_pending_alerts_incident ON pending_alerts(incident_id);
