/**
 * Removes things that look like secrets from alert payloads before they're stored with an incident,
 * shown to a coding agent or sent to an AI model. Errs on the side of redacting: a payload that
 * loses a harmless value is better than a key that ends up in a prompt.
 */
const REDACTED = "[REDACTED]";

// Field names whose values are secrets, in JSON ("password": "…"), headers (Authorization: …) or
// key=value text (token=…).
const SECRET_NAME =
  "(?:pass(?:word|wd|phrase)?|pwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth(?:orization)?|api[_-]?key|apikey|x[_-]?api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|session(?:[_-]?id)?|cookie|set[_-]?cookie|credentials?|signature|sig|dsn)";

// The name may have a prefix (PGPASSWORD, stripe_secret_key) and a suffix after _ or - (session_id),
// but not a bare suffix, so "author" and "tokens" stay.
const NAME = `[A-Za-z0-9_.-]*?${SECRET_NAME}(?:[_-][A-Za-z0-9_-]*)?`;

const PATTERNS: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // PEM private keys
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  // JSON "name": "value" (also single-quoted)
  [new RegExp(`(["']${NAME}["']\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^,}\\s]+)`, "gi"), (_m, k) => `${k}"${REDACTED}"`],
  // Header lines: Authorization: Bearer xyz, Cookie: a=b
  [new RegExp(`(^|[\\s{,;])(${SECRET_NAME})(\\s*:\\s*)([^\\n\\r]+)`, "gim"), (_m, pre, k, sep) => `${pre}${k}${sep}${REDACTED}`],
  // key=value in URLs, query strings, env dumps
  [new RegExp(`(\\b${NAME}=)([^&\\s"'<>]+)`, "gi"), (_m, k) => `${k}${REDACTED}`],
  // Credentials in URLs: https://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):([^\s/@]+)@/gi, (_m, pre) => `${pre}:${REDACTED}@`],
  // Bearer tokens anywhere
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Well-known key formats
  [/\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-|live_|test_)?[A-Za-z0-9_-]{16,}|rk_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|tca_[A-Za-z0-9_-]{20,}|tc_[A-Za-z0-9_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,})\b/g, REDACTED],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep as never);
  return out;
}

/** Redacts and caps a payload for storage. */
export function redactPayload(raw: string, max = 16 * 1024): string {
  const r = redact(raw);
  return r.length > max ? `${r.slice(0, max)}\n…[truncated, ${r.length - max} more characters]` : r;
}
