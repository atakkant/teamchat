import assert from "node:assert/strict";
import { test } from "node:test";
import { redact, redactPayload } from "../../src/redact";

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
