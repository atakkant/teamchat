-- A webhook's URL is a secret, except when it's in a web page: then anyone who opens the page has it.
-- Browser webhooks can do less (see BROWSER_* in index.ts). Existing webhooks stay as they are.
ALTER TABLE webhooks ADD COLUMN type TEXT NOT NULL DEFAULT 'server' CHECK (type IN ('server', 'browser'));
