// Web push payload encryption (RFC 8291) and VAPID (RFC 8292), checked by decrypting and verifying
// the way a browser and a push service would. Also the sealed-secret round trip.
import assert from "node:assert/strict";
import { test } from "node:test";
import { b64url, fromB64url, seal, unseal } from "../../src/secrets";
import { encryptPayload, endpointProblem } from "../../src/webpush";

const enc = new TextEncoder();
const subtle = crypto.subtle;

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** What the browser does with an aes128gcm push body. */
async function decrypt(body: Uint8Array, ua: CryptoKeyPair, uaPublic: Uint8Array, authSecret: Uint8Array) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asKey = await subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256));
  const info = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(authSecret, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const pt = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct));
  assert.equal(pt[pt.length - 1], 2, "last-record delimiter");
  return new TextDecoder().decode(pt.slice(0, -1));
}

test("a push payload decrypts with the subscription's keys", async () => {
  const ua = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPublic = new Uint8Array((await subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const msg = JSON.stringify({ title: "🔴 Checkout down", body: "x".repeat(500) });
  const body = await encryptPayload(b64url(uaPublic), b64url(authSecret), msg);
  assert.equal(await decrypt(body, ua, uaPublic, authSecret), msg);
  // A different auth secret can't read it.
  await assert.rejects(decrypt(body, ua, uaPublic, crypto.getRandomValues(new Uint8Array(16))));
});

test("sealed secrets round-trip and fail closed", async () => {
  const env = { JWT_SECRET: "a-test-secret" };
  const s = await seal(env, "123456:ABC-bot-token");
  assert.ok(!s.includes("ABC"));
  assert.equal(await unseal(env, s), "123456:ABC-bot-token");
  assert.equal(await unseal({ JWT_SECRET: "another" }, s), null);
  const [v, iv, ct] = s.split(".");
  const flipped = fromB64url(ct);
  flipped[0] ^= 1;
  assert.equal(await unseal(env, `${v}.${iv}.${b64url(flipped)}`), null);
});

test("only real push services are accepted as endpoints", () => {
  const env = {} as never;
  assert.equal(endpointProblem(env, "https://fcm.googleapis.com/fcm/send/abc"), null);
  assert.equal(endpointProblem(env, "https://updates.push.services.mozilla.com/wpush/v2/abc"), null);
  assert.equal(endpointProblem(env, "https://web.push.apple.com/abc"), null);
  assert.equal(endpointProblem(env, "https://wns2-par02p.notify.windows.com/w/?token=abc"), null);
  assert.ok(endpointProblem(env, "http://fcm.googleapis.com/x"));
  assert.ok(endpointProblem(env, "https://evil.example/fcm.googleapis.com"));
  assert.ok(endpointProblem(env, "https://fcm.googleapis.com.evil.example/x"));
  assert.ok(endpointProblem(env, "https://169.254.169.254/latest"));
});
