-- AI first response: which provider writes the triage note when an incident opens.
-- NULL = automatic (Claude if ANTHROPIC_API_KEY is set, else Gemini if GEMINI_API_KEY is set, else off).
-- 'off', 'anthropic', 'gemini' or 'workers-ai' choose explicitly.
ALTER TABLE workspaces ADD COLUMN triage_provider TEXT;
