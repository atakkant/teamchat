import assert from "node:assert/strict";
import { test } from "node:test";
import { cut, redact, redactPayload, redactValue } from "../../src/redact";

test("secrets in JSON, headers, query strings and URLs are redacted", () => {
  const cases: [string, string][] = [
    ['{"password":"hunter22","user":"bob"}', "hunter22"],
    ['{"api_key": "abc123def456", "ok": true}', "abc123def456"],
    ["{'access_token': 'zzz-top-secret'}", "zzz-top-secret"],
    ["Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"],
    ["Cookie: session=deadbeefcafe; theme=dark", "deadbeefcafe"],
    ["GET /callback?code=1&token=s3cr3tvalue HTTP/1.1", "s3cr3tvalue"],
    ["postgres://app:pa55word@db.example.com:5432/prod", "pa55word"],
    ["key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA leaked", "sk-ant-api03-AAAAAAAAAAAAAAAAAAAA"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123 in logs", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["AWS AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLXZhbHVl", "eyJzdWIiOiIxMjM0NSJ9"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----", "MIIEow"],
    ['{"dsn":"https://abc@o1.ingest.sentry.io/1"}', "o1.ingest.sentry.io"],
    ["PGPASSWORD=sup3rs3cret pg_dump", "sup3rs3cret"],
    ['{"stripe_secret_key":"rk_x_abcdef"}', "rk_x_abcdef"],
    ['{"session_id": "abc123"}', "abc123"],
  ];
  for (const [input, secret] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.ok(out.includes("[REDACTED]"), out);
  }
});

test("ordinary diagnostic text is kept", () => {
  const text = "TypeError: Cannot read properties of undefined (reading 'id')\n    at handler (src/api/users.ts:42:13)\nstatus=502 latency=1200ms";
  assert.equal(redact(text), text);
  assert.equal(redact('{"title":"DB down","severity":"critical","key":"db"}'), '{"title":"DB down","severity":"critical","key":"db"}');
  assert.equal(redact('{"author":"bob","tokens":1200,"design":"x"}'), '{"author":"bob","tokens":1200,"design":"x"}');
});

test("payloads are capped", () => {
  const out = redactPayload("x".repeat(20_000), 1000);
  assert.ok(out.length < 1100);
  assert.match(out, /truncated, 19000 more/);
});

const TAIL_ROOM = 520;
const gone = (input: string, ...secrets: string[]) => {
  const out = redact(input);
  for (const s of secrets) assert.ok(!out.includes(s), `${s} survived: ${out}`);
  assert.ok(out.includes("[REDACTED]"), out);
  return out;
};
// Built from parts so secret scanners don't flag this file.
const WHSEC = ["whsec", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"].join("_");
const SUPABASE = ["sb", "secret", "N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz"].join("_");
const SLACK = ["https://hooks.slack.com/services", "T0ABCDEF1", "B0ABCDEF2", "abcdEFGHijklMNOPqrstUVWX"].join("/");
const TELEGRAM = ["123456789", "AAH-fakefakefakefakefakefakefakefak"].join(":");

test("Stripe webhook secrets and live keys", () => {
  gone(`signing with ${WHSEC} failed`, WHSEC);
  const key = ["sk", "live", "51Habcdefghijklmnop"].join("_");
  gone(`stripe: ${key}`, key);
});

test("Supabase secret keys", () => void gone(`createClient(url, ${SUPABASE})`, SUPABASE));

test("Slack webhook URLs, plain and with JSON-escaped slashes", () => {
  gone(`POST ${SLACK} 404`, "T0ABCDEF1", "abcdEFGHijklMNOPqrstUVWX");
  gone(SLACK.replaceAll("/", "\\/"), "abcdEFGHijklMNOPqrstUVWX");
});

test("Telegram bot URLs and bare bot tokens", () => {
  gone(`fetch https://api.telegram.org/bot${TELEGRAM}/sendMessage failed`, TELEGRAM, TELEGRAM.split(":")[1]);
  gone(`bot ${TELEGRAM}`, TELEGRAM.split(":")[1]);
});

test("passwords in URLs: with no user name, and with @ or / in them", () => {
  assert.equal(gone("redis://:hunter22@cache:6379/0", "hunter22"), "redis://:[REDACTED]@cache:6379/0");
  assert.equal(gone("postgres://app:p@ss@w0rd@db:5432/x", "p@ss", "w0rd"), "postgres://app:[REDACTED]@db:5432/x");
  gone("redis://:ab/cd+ef@cache:6379", "ab/cd");
  const port = "http://localhost:4873/@scope/pkg and https://example.com:8443/a/b@2x.png";
  assert.equal(redact(port), port);
});

test("key = value with spaces around the sign, quoted or not", () => {
  gone("password = hunter22", "hunter22");
  gone("DB_PASSWORD\t=\t'hunter two'", "hunter", "two");
  gone('api_key = "abc def"', "abc", "def");
  assert.equal(redact("PASSWORD=\nHOST=db1"), "PASSWORD=\nHOST=db1", "an empty value doesn't swallow the next line");
  assert.equal(redact("if (token == null) return"), "if (token == null) return");
});

test("headers and YAML with a prefix", () => {
  gone("X-Auth-Token: abcdef123", "abcdef123");
  gone("  db_password: hunter22", "hunter22");
});

test("secrets in JSON that is itself inside a string, at any depth", () => {
  let doc: unknown = { password: 'x1"y\\2', note: "keep me", n: { client_secret: "s3cr3t" }, after: "kept too" };
  for (let depth = 0; depth < 4; depth++) {
    const raw = JSON.stringify(doc);
    const out = gone(raw, "y\\", "s3cr3t", "x1");
    assert.ok(out.includes("keep me") && out.includes("kept too"), out);
    let back = JSON.parse(out); // still valid, all the way down
    for (let i = 0; i < depth; i++) back = JSON.parse(back.text);
    assert.deepEqual(back, { password: "[REDACTED]", note: "keep me", n: { client_secret: "[REDACTED]" }, after: "kept too" });
    doc = { text: raw };
  }
  gone('{"text":"{\\u0022password\\u0022:\\u0022hunter22\\u0022}"}', "hunter22"); // how .NET escapes quotes
});

test("a secret's value that is a list or an object goes entirely", () => {
  const out = gone('{"tokens_used":3,"credentials":{"user":"a","list":["b}",{"c":"dd"}]},"cookie":["one","two"],"ok":true}', "dd", "one", "two", "b}");
  assert.deepEqual(JSON.parse(out), { tokens_used: 3, credentials: "[REDACTED]", cookie: "[REDACTED]", ok: true });
});

test("a header inside a JSON string stops at the end of its line or string", () => {
  const out = gone(JSON.stringify({ text: "Authorization: Bearer abcdefghijkl\nat pay.ts:3", route: "/pay" }), "abcdefghijkl");
  assert.deepEqual(JSON.parse(out), { text: "Authorization: [REDACTED]\nat pay.ts:3", route: "/pay" });
});

test("a key without its end is redacted to the end", () => {
  gone("oops -----BEGIN PRIVATE KEY-----\nMIIEow\nabcdef", "MIIEow", "abcdef");
});

test("ordinary words stay", () => {
  for (const text of [
    "author: Bob, tokens: 12, designs = 3, secretary: Ann",
    "SELECT * FROM authors WHERE id=3",
    "at auth (src/auth.ts:10:3) https://example.com/a?b=c&author=x",
    "tokenizer = fast",
  ]) assert.equal(redact(text), text);
});

test("hostile input stays fast", () => {
  const n = 64 * 1024;
  const fill = (s: string) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const b64url = Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64url").slice(0, n);
  const inputs: Record<string, string> = {
    "a-": fill("a-"), "a.": fill("a."), base64url: b64url, letters: fill("a"), spaces: `password${" ".repeat(n)}`, "a ": fill("a "),
    "password-": fill("password-"), "eyJ-": fill("eyJ-"), "eyJ.": fill("eyJabcdefgh.eyJ-"), "a://": fill("a://"), "a://b:": fill("a://b:"), "://:": fill("a://:b"),
    pem: fill("-----BEGIN PRIVATE KEY-----"), "Bearer ": fill("Bearer "), quotes: fill('"'), 'password="': fill('password="\\"'), 'x="': fill('x="\\"'),
    '{"token":[': fill('{"token":['), backslashes: fill("\\"), 'a\\"': fill('a\\\\"'), "token:": fill("token:"), "=": fill("="), "sk-": fill("sk-_"), "1": fill("1"), "bot1:": fill("bot1:"),
    "json token=": JSON.stringify({ text: fill("token=a ") }), "json token:": JSON.stringify({ text: fill("token:\n") }), "long name": `${fill("password-")}=x`, "[": fill("["),
    'token":"\\': `"token":"${fill("\\")}`,
  };
  redact(b64url); // warm up
  for (const [name, input] of Object.entries(inputs)) {
    const best = Math.min(...[1, 2, 3].map(() => { const t = performance.now(); redact(input); return performance.now() - t; }));
    assert.ok(best < 100, `${name}: ${best.toFixed(0)} ms`);
  }
});

test("the size cap never leaves half a secret behind", () => {
  const max = 1000;
  const parts = ["a1B2", "N7UN", "AAH-", "hunter", "abcdEFGH", "abcdefgh", "MIIE"];
  const secrets = [
    WHSEC, SUPABASE, TELEGRAM, SLACK, `https://api.telegram.org/bot${TELEGRAM}/x`, "postgres://app:hunter22hunter22@db/x", "redis://:hunter22@h",
    "password=hunter22hunter22", '"password":"hunter22 hunter22"', '{\\"password\\":\\"hunter22 hunter22\\"}', "Bearer abcdefghijklmnop", "-----BEGIN PRIVATE KEY-----\nMIIEowMIIEow\n-----END PRIVATE KEY-----",
  ];
  for (const secret of secrets) {
    for (let before = max - secret.length - 1; before <= max; before++) {
      const input = `${"x ".repeat(max).slice(0, before - 1)} ${secret} tail`;
      const kept = redact(cut(input, max));
      assert.ok(kept.length > max - TAIL_ROOM, "only the end is dropped");
      for (const p of parts) assert.ok(!kept.includes(p), `${secret} after ${before}: ${kept.slice(-80)}`);
    }
  }
  assert.ok(redactPayload(`${"x ".repeat(20_000)}`).length < 17_000);
});

test("nested values are redacted without breaking their structure", () => {
  const evidence = { url: "https://u:p4ss@h/", statusCode: 500, token: "abc", none: null, list: ["Cookie: sid=1", 2], responseSnippet: 'oops token: abc123 "more" -----BEGIN PRIVATE KEY----- MII' };
  assert.deepEqual(redactValue(evidence), {
    url: "https://u:[REDACTED]@h/", statusCode: 500, token: "[REDACTED]", none: null, list: ["Cookie: [REDACTED]", 2], responseSnippet: "oops token: [REDACTED]",
  });
});
