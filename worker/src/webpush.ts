import { type SendResult, resultOf, send } from "./delivery";
import { b64url, fromB64url, seal, unseal } from "./secrets";
import type { Env } from "./types";

/**
 * Web Push (RFC 8030) with VAPID (RFC 8292) and payload encryption (RFC 8291, aes128gcm), on
 * WebCrypto only. The server makes its own VAPID key pair the first time it's needed and keeps it
 * in D1 (the private half sealed), so there's nothing to configure.
 */

const enc = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

interface Vapid {
  publicKey: string; // uncompressed P-256 point, base64url (what browsers call applicationServerKey)
  privateKey: CryptoKey;
}

let cached: { secret: string; vapid: Promise<Vapid> } | null = null;

export function vapidKeys(env: Env): Promise<Vapid> {
  if (cached?.secret === env.JWT_SECRET) return cached.vapid;
  const vapid = loadOrCreateVapid(env);
  cached = { secret: env.JWT_SECRET, vapid };
  vapid.catch(() => (cached = null));
  return vapid;
}

async function loadOrCreateVapid(env: Env): Promise<Vapid> {
  const read = () => env.DB.prepare(`SELECT value FROM server_keys WHERE name = 'vapid'`).first<{ value: string }>();
  let row = await read();
  if (!row) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = b64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const value = JSON.stringify({ publicKey, privateJwk: await seal(env, JSON.stringify(jwk)) });
    // Two requests racing here both try; the first one wins and both read it back.
    await env.DB.prepare(`INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('vapid', ?, ?)`).bind(value, Date.now()).run();
    row = await read();
  }
  const { publicKey, privateJwk } = JSON.parse(row!.value) as { publicKey: string; privateJwk: string };
  const jwk = await unseal(env, privateJwk);
  if (!jwk) throw new Error("The VAPID key can't be unsealed (was JWT_SECRET changed?)");
  const privateKey = await crypto.subtle.importKey("jwk", JSON.parse(jwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { publicKey, privateKey };
}

/** The VAPID Authorization header for one push service origin (a JWT signed with ES256). */
export async function vapidHeader(env: Env, endpoint: string, now = Date.now()): Promise<string> {
  const { publicKey, privateKey } = await vapidKeys(env);
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "https://github.com/atakkant/teamchat" })),
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${publicKey}`;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** Encrypts a payload for one subscription (RFC 8291), as a single aes128gcm record. */
export async function encryptPayload(p256dh: string, auth: string, plaintext: string, salt = crypto.getRandomValues(new Uint8Array(16))): Promise<Uint8Array> {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const record = concat(enc.encode(plaintext), new Uint8Array([2])); // 0x02: the last (only) record
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, record));

  const rs = new Uint8Array([0, 0, 0x10, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

/**
 * Only real browser push services are accepted as endpoints, so a subscription can't make the
 * server POST to an arbitrary URL. PUSH_TEST_ORIGIN lets the integration tests use a local sink.
 */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
export function endpointProblem(env: Env, endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "Not a URL";
  }
  if (env.PUSH_TEST_ORIGIN && url.origin === env.PUSH_TEST_ORIGIN) return null;
  if (url.protocol !== "https:" || !PUSH_HOSTS.test(url.hostname)) return "That push service isn't supported";
  return null;
}

export interface WebPushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Sends one push. Returns "gone" when the subscription has expired (it should be deleted). */
export async function sendWebPush(
  env: Env,
  sub: WebPushSub,
  payload: unknown,
  opts: { urgency?: "high" | "normal"; ttl?: number; topic?: string } = {},
): Promise<SendResult> {
  if (endpointProblem(env, sub.endpoint)) return "gone";
  let body: Uint8Array;
  try {
    body = await encryptPayload(sub.p256dh, sub.auth, JSON.stringify(payload));
  } catch (err) {
    console.error("Web push failed: the subscription's keys aren't valid", err);
    return "permanent";
  }
  const headers: Record<string, string> = {
    Authorization: await vapidHeader(env, sub.endpoint),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(opts.ttl ?? 3600),
    Urgency: opts.urgency ?? "normal",
  };
  if (opts.topic) headers.Topic = opts.topic.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  try {
    const res = await send(sub.endpoint, { method: "POST", headers, body });
    if (res.status === 404 || res.status === 410) return "gone";
    const result = resultOf(res.status);
    if (result !== "ok") console.error("Web push failed", new URL(sub.endpoint).hostname, res.status, (await res.text().catch(() => "")).slice(0, 200));
    return result;
  } catch (err) {
    console.error("Web push failed", err);
    return "temporary";
  }
}
