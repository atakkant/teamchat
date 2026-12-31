import assert from "node:assert/strict";
import { test } from "node:test";
import { base32, fromBase32, matchTotp, newTotpSecret, otpauthUri, totpCode } from "../../src/totp";

// The published test values from RFC 6238, appendix B (SHA-1; the last 6 of their 8 digits).
const RFC_SECRET = base32(new TextEncoder().encode("12345678901234567890"));
const RFC = [
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
] as const;

test("codes match the RFC 6238 test values", async () => {
  for (const [sec, code] of RFC) assert.equal(await totpCode(RFC_SECRET, Math.floor(sec / 30)), code);
});

test("base32 matches RFC 4648 and round-trips", () => {
  assert.equal(base32(new TextEncoder().encode("foobar")), "MZXW6YTBOI");
  assert.match(newTotpSecret(), /^[A-Z2-7]{32}$/);
  for (let n = 1; n < 40; n++) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    assert.deepEqual(fromBase32(base32(bytes)), bytes);
  }
});

test("a code counts for its own 30 seconds and one step either side, and nothing else", async () => {
  const at = 1_800_000_000_000;
  const step = at / 30_000;
  for (const [offset, ok] of [[-2, false], [-1, true], [0, true], [1, true], [2, false]] as const) {
    assert.equal(await matchTotp(RFC_SECRET, await totpCode(RFC_SECRET, step + offset), at), ok ? step + offset : null, `offset ${offset}`);
  }
  for (const bad of ["", "12345", "1234567", "abcdef", "12 456"]) assert.equal(await matchTotp(RFC_SECRET, bad, at), null);
});

test("the link for the app is escaped", () => {
  assert.equal(
    otpauthUri("ABC", "Ops & Co", "mia+x@example.com"),
    "otpauth://totp/Ops%20%26%20Co:mia%2Bx%40example.com?secret=ABC&issuer=Ops%20%26%20Co",
  );
});
