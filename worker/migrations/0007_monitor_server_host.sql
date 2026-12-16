-- The hostname the server was reached on when a monitor was added, so the cron checks (which have no
-- request to read it from) can refuse that host on every check and redirect, not only at creation.
ALTER TABLE monitors ADD COLUMN server_host TEXT;
