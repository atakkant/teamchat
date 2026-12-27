/**
 * Removes things that look like secrets from alert payloads before they're stored with an incident,
 * shown to a coding agent or sent to an AI model. Errs on the side of redacting: a payload that
 * loses a harmless value is better than a key that ends up in a prompt.
 *
 * Strangers can post to a browser webhook, so the input is hostile: every step here takes time
 * proportional to its length. When adding a pattern, make sure it can't start matching at every
 * character of a long run and then fail (anchor it with a lookbehind, or bound its repeats).
 */
const REDACTED = "[REDACTED]";

// Names whose values are secrets, in JSON ("password": "…"), headers (Authorization: …) or
// key=value text (token=…). A prefix is fine (PGPASSWORD, stripe_secret_key), and so is a suffix
// after _ or - (session_id), but not a bare suffix, so "author" and "tokens" stay.
const SECRET_NAME =
  /(?:pass(?:word|wd|phrase)?|pwd|secret|token|auth(?:orization)?|api[_-]?key|(?:access|secret|private)[_-]?key|session(?:[_-]?id)?|cookie|credentials?|signature|sig|dsn)(?:$|[_-])/i;

const PATTERNS: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // PEM private keys. One without its end (cut off) goes up to the end of its string or of the text.
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[^"'<>]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|(?=["'<>])|$)/g, REDACTED],
  // Credentials in URLs: https://user:pass@host, redis://:pass@host. The password ends at the last @
  // before the path; the second pattern is for one with a / in it (but host:8080/a@b isn't one).
  [/(?<![a-z0-9+.-])([a-z0-9+.-]+:(?:\\*\/){2}[^\s/:@"'<>]*):([^\s/"'<>]+)@/gi, `$1:${REDACTED}@`],
  [
    /(?<![a-z0-9+.-])([a-z0-9+.-]+:(?:\\*\/){2}[^\s/:@"'<>]*):([^\s"'<>]{1,200})@/gi,
    (m, pre, pass) => (/^\d{1,5}\\*\//.test(pass) || pass.startsWith(REDACTED) ? m : `${pre}:${REDACTED}@`),
  ],
  // Webhook URLs, where the path is the secret
  [/(hooks\.slack(?:-gov)?\.com|discord(?:app)?\.com(?:\\*\/)api(?:\\*\/v\d+)?(?:\\*\/)webhooks)(?:\\*\/[^\s"'<>\\/]+)+/gi, `$1/${REDACTED}`],
  [/(\/api\\*\/(?:hooks|beat)\\*\/)[A-Za-z0-9_-]{20,}/g, `$1${REDACTED}`],
  // Telegram bot tokens, in API URLs and anywhere else
  [/(api\.telegram\.org\\*\/(?:file\\*\/)?bot)[^\s/"'<>\\]+/gi, `$1${REDACTED}`],
  [/(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, REDACTED],
  // Bearer tokens anywhere
  [/\bBearer[ \t]{1,20}[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`],
  // JWTs, also without their signature
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,300}\.eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED],
  // Well-known key formats
  [
    /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=_-]{10,}|sb_secret_[A-Za-z0-9_-]{10,}|sbp_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{30,}|tca_[A-Za-z0-9_-]{20,}|tc_[A-Za-z0-9_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,})/g,
    REDACTED,
  ],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep as never);
  return redactNamed(out);
}

// ---------- Secrets recognised by their name ----------

/** A quote as it's written: `"`, or `\"` in JSON inside a string, `\\\"` one level deeper; or \u0022. */
interface Quote {
  raw: string;
  escapes: number; // backslashes before it; -1 for the \u0022 form
}

// A name, maybe the quote that ends it, and : or =. The lookbehind starts it only at the beginning of
// a word, so a long word is looked at once and not once per character.
const NAME = /(?<![\w.-])([\w.-]+)(\\*["']|\\+u002[27])?[ \t]{0,20}([:=])/g;
const QUOTE = /\\*["']|\\+u002[27]/y;
const SPACES = /\s{0,64}/y;
const BLANKS = /[ \t]{0,64}/y;
const BARE = /[^,}\]\s]+/y; // an unquoted JSON value
const WORD = /[^&\s"'<>]+/y; // the value in a query string or an env dump

const quote = (raw: string): Quote => ({ raw, escapes: /["']$/.test(raw) ? raw.length - 1 : -1 });

function at(re: RegExp, text: string, pos: number): string | null {
  re.lastIndex = pos;
  return re.exec(text)?.[0] ?? null;
}

function backslashesBefore(text: string, i: number, from: number): number {
  let n = 0;
  while (i - n - 1 >= from && text[i - n - 1] === "\\") n++;
  return n;
}

/** Where the string opened by q (its content starting at `from`) ends, and where the text after it starts. */
function closing(text: string, from: number, q: Quote): { end: number; next: number } {
  if (q.escapes < 0) {
    const i = text.indexOf(q.raw, from);
    return i < 0 ? { end: text.length, next: text.length } : { end: i, next: i + q.raw.length };
  }
  const ch = q.raw[q.raw.length - 1];
  for (let i = text.indexOf(ch, from); i >= 0; i = text.indexOf(ch, i + 1)) {
    const n = backslashesBefore(text, i, from);
    if (n < q.escapes) return { end: i - n, next: i - n }; // the string around it ended first
    // At each level of nesting, a backslash or a quote inside the string adds its own backslashes.
    if (n % (2 * (q.escapes + 1)) === q.escapes) return { end: i - q.escapes, next: i + 1 };
  }
  return { end: text.length, next: text.length };
}

/** The end of the JSON object or list that starts at `from`. */
function balanced(text: string, from: number, q: Quote): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (--depth === 0) return i + 1;
    } else if (c === '"' && q.escapes >= 0) {
      const n = backslashesBefore(text, i, from);
      if (n < q.escapes) return i - n;
      i = closing(text, i + 1, { raw: '\\'.repeat(q.escapes) + '"', escapes: q.escapes }).next - 1;
    }
  }
  return text.length;
}

/**
 * Where an unquoted value in text[from, to) must stop at the latest. In a JSON document that's
 * the end of the string it's in, or an escaped line break in it, so the document stays valid.
 */
function limitOf(text: string, from: number, to: number, json: boolean): number {
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === "\n" || c === "\r") return i;
    if (json && c === '"') return i;
    if (json && c === "\\") {
      if (text[i + 1] === "n" || text[i + 1] === "r") return i;
      i++; // whatever it escapes is part of the value
    }
  }
  return to;
}

function isJson(text: string): boolean {
  if (!/^\s*[{["]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function redactNamed(text: string): string {
  const json = isJson(text);
  let out = "";
  let copied = 0;
  /** Replaces text[from, to) and continues after it, so nothing is looked at twice. */
  const replace = (from: number, to: number, by: string, next = to) => {
    out += text.slice(copied, from) + by;
    copied = to;
    NAME.lastIndex = Math.max(next, from);
  };

  NAME.lastIndex = 0;
  for (let m = NAME.exec(text); m; m = NAME.exec(text)) {
    const [, name, nameQuote, sep] = m;
    if (!SECRET_NAME.test(name)) continue;
    const after = NAME.lastIndex;
    const structured = sep === ":" && !!nameQuote; // "name": value

    if (sep === "=" && /[=>]/.test(text[after] ?? "")) continue; // ==, =>
    if (sep === ":" && !nameQuote) {
      // A header or YAML line. Not auth.ts:12, https:// or Auth::check.
      if (/[/:]/.test(text[after] ?? "") || /[^\s"'{,;([\\]/.test(text[m.index - 1] ?? " ")) continue;
      const from = after + at(BLANKS, text, after)!.length;
      const to = limitOf(text, from, text.length, json);
      if (to > from) replace(from, to, REDACTED);
      continue;
    }

    const from = after + at(structured ? SPACES : BLANKS, text, after)!.length;
    const open = at(QUOTE, text, from);
    if (open) {
      const start = from + open.length;
      const { end, next } = closing(text, start, quote(open));
      if (end > start) replace(start, end, REDACTED, next);
    } else if (structured && (text[from] === "{" || text[from] === "[")) {
      replace(from, balanced(text, from, quote(nameQuote)), nameQuote + REDACTED + nameQuote);
    } else if (structured) {
      const value = at(BARE, text, from);
      if (value && !/^(?:null|true|false)$/.test(value)) replace(from, from + value.length, nameQuote + REDACTED + nameQuote);
    } else {
      const value = at(WORD, text, from);
      if (!value) continue;
      let to = json ? limitOf(text, from, from + value.length, true) : from + value.length;
      // A backslash right before a quote belongs to the quote.
      if (/["']/.test(text[to] ?? "")) while (to > from && text[to - 1] === "\\") to--;
      if (to > from) replace(from, to, REDACTED);
    }
  }
  return out + text.slice(copied);
}

// ---------- Size caps ----------

const TAIL = 512; // longer than any format above that isn't recognised from its beginning alone

/**
 * Cuts text to at most max characters before it's redacted. A secret cut in half may no longer look
 * like one, so the word the cut went through is dropped too.
 */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  while (end > 0 && max - end < TAIL && !/[\s"'<>]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

/** Redacts and caps a payload for storage. */
export function redactPayload(raw: string, max = 16 * 1024): string {
  // Redacting makes text shorter, so start with more than is kept, but not with all of a huge one.
  const r = redact(cut(raw, max * 2));
  const more = raw.length > max * 2 ? raw.length - max : r.length - max;
  return more > 0 ? `${r.slice(0, max)}\n…[truncated, ${more} more characters]` : r;
}

/** Redacts every string in a JSON-like value, and everything under a name that says it's a secret. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, v !== null && v !== undefined && SECRET_NAME.test(k) ? REDACTED : redactValue(v)]),
  );
}
