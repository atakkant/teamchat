// Phone alerts without the app: web push (encrypted, VAPID-signed), ntfy and Telegram routes, the
// acknowledge links they carry, and reminders re-pushing through them. A local HTTP sink stands in
// for the push service, ntfy and the Telegram API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { webcrypto as wc } from "node:crypto";
import { signupOwner, sleep, startWorker } from "./helpers.mjs";

const subtle = wc.subtle;
const enc = new TextEncoder();
const b64url = (b) => Buffer.from(b).toString("base64url");
const fromB64url = (s) => new Uint8Array(Buffer.from(s, "base64url"));

let w, owner, ch, hookUrl, sink, sinkOrigin, ua, uaPublic, authSecret;
const got = []; // requests the sink received
const down = new Set(); // URLs that answer 503
const BOT = `123456789:${"A".repeat(35)}`;

async function until(fn, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await sleep(150);
  }
}
const hook = (body) => fetch(hookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function hkdf(salt, ikm, info, bytes) {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}
async function decryptPush(body) {
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]);
  const asKey = await subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const pt = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, body.subarray(21 + body[20])));
  return JSON.parse(new TextDecoder().decode(pt.subarray(0, -1)));
}
async function verifyVapid(header, endpoint) {
  const m = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(m, "vapid header shape");
  const [h, c, sig] = m[1].split(".");
  const key = await subtle.importKey("raw", fromB64url(m[2]), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(sig), enc.encode(`${h}.${c}`)), "VAPID signature verifies");
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  assert.equal(claims.aud, new URL(endpoint).origin);
  assert.ok(claims.exp * 1000 > Date.now() && claims.exp * 1000 < Date.now() + 25 * 3600_000);
  assert.ok(claims.sub);
  return m[2];
}

before(async () => {
  sink = createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      got.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (down.has(req.url)) return res.writeHead(503).end();
      if (req.url.startsWith("/push/gone")) return res.writeHead(410).end();
      if (req.url.endsWith("/getUpdates?limit=50")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, result: [{ message: { chat: { id: 4242, first_name: "Ada" } } }] }));
      }
      res.writeHead(req.url.startsWith("/push/") ? 201 : 200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  sinkOrigin = `http://127.0.0.1:${sink.address().port}`;
  w = await startWorker({ PUSH_TEST_ORIGIN: sinkOrigin, TELEGRAM_API_BASE: `${sinkOrigin}/tg` });
  owner = await signupOwner(w, "Ops");
  ch = (await w.api("/api/channels", { token: owner.token, json: { name: "prod", kind: "private" } })).channel.id;
  hookUrl = (await w.api(`/api/channels/${ch}/webhooks`, { token: owner.token, json: { name: "Shop" } })).url;
  ua = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  uaPublic = new Uint8Array(await subtle.exportKey("raw", ua.publicKey));
  authSecret = wc.getRandomValues(new Uint8Array(16));
});
after(() => {
  w?.stop();
  sink?.close();
});

describe("setting up", () => {
  test("web push: the server key is stable; only real push services are accepted", async () => {
    const a = await w.api("/api/push/web/key", { token: owner.token });
    const b = await w.api("/api/push/web/key", { token: owner.token });
    assert.equal(a.publicKey, b.publicKey);
    assert.equal(fromB64url(a.publicKey).length, 65);
    assert.ok(!w.sql(`SELECT value FROM server_keys WHERE name = 'vapid'`)[0].value.includes('"d"'), "private key is sealed");
    const keys = { p256dh: b64url(uaPublic), auth: b64url(authSecret) };
    const bad = await w.api("/api/push/web/subscribe", { token: owner.token, json: { endpoint: "https://evil.example/push", keys }, raw: true });
    assert.equal(bad.status, 400);
    const ok = await w.api("/api/push/web/subscribe", { token: owner.token, json: { endpoint: `${sinkOrigin}/push/abc`, keys } });
    assert.equal(ok.ok, true);
  });

  test("ntfy and Telegram routes: validated, secrets sealed and never returned", async () => {
    const bad = await w.api("/api/routes", { token: owner.token, json: { kind: "ntfy", server: "http://10.0.0.1", topic: "x" }, raw: true });
    assert.equal(bad.status, 400);
    const badTopic = await w.api("/api/routes", { token: owner.token, json: { kind: "ntfy", topic: "has space" }, raw: true });
    assert.equal(badTopic.status, 400);
    await w.api("/api/routes", { token: owner.token, json: { kind: "ntfy", server: sinkOrigin, topic: "tc-secret-topic", token: "tk_secret_123", minSeverity: "warning" } });
    const { chats } = await w.api("/api/routes/telegram/chats", { token: owner.token, json: { botToken: BOT } });
    assert.deepEqual(chats, [{ id: "4242", name: "Ada" }]);
    await w.api("/api/routes", { token: owner.token, json: { kind: "telegram", botToken: BOT, chatId: "4242", minSeverity: "critical" } });
    const { routes, webPushEndpoints } = await w.api("/api/routes", { token: owner.token });
    assert.equal(routes.length, 2);
    assert.equal(webPushEndpoints.length, 1);
    const listed = JSON.stringify(routes);
    const stored = JSON.stringify(w.sql(`SELECT config FROM alert_routes`));
    for (const secret of ["tk_secret_123", "tc-secret-topic", BOT]) {
      assert.ok(!listed.includes(secret), `${secret} not returned`);
      assert.ok(!stored.includes(secret), `${secret} sealed in D1`);
    }
  });
});

describe("a critical alert", () => {
  let push, ntfy, tg;
  test("reaches web push, ntfy (highest priority) and Telegram, each with an acknowledge action", async () => {
    got.length = 0;
    await hook({ title: "Checkout down", text: "502 from /pay", severity: "critical", key: "co" });
    await until(() => got.some((r) => r.url === "/push/abc") && got.some((r) => r.url === "/") && got.some((r) => r.url.includes("/sendMessage")));
    push = got.find((r) => r.url === "/push/abc");
    assert.equal(push.headers["content-encoding"], "aes128gcm");
    assert.equal(push.headers.urgency, "high");
    await verifyVapid(push.headers.authorization, `${sinkOrigin}/push/abc`);
    const payload = await decryptPush(push.body);
    assert.match(payload.title, /Checkout down/);
    assert.equal(payload.severity, "critical");
    assert.ok(payload.ackToken);
    assert.match(payload.url, new RegExp(`#open=.+:${ch}$`));

    ntfy = JSON.parse(got.find((r) => r.url === "/").body);
    assert.equal(got.find((r) => r.url === "/").headers.authorization, "Bearer tk_secret_123");
    assert.equal(ntfy.topic, "tc-secret-topic");
    assert.equal(ntfy.priority, 5);
    assert.match(ntfy.title, /Checkout down/);
    assert.equal(ntfy.actions[0].action, "http");
    assert.equal(ntfy.actions[0].method, "POST");
    assert.match(ntfy.actions[0].url, /\/api\/push\/ack\?t=/);

    const tgReq = got.find((r) => r.url.includes("/sendMessage"));
    assert.equal(tgReq.url, `/tg/bot${BOT}/sendMessage`);
    tg = JSON.parse(tgReq.body);
    assert.equal(tg.chat_id, "4242");
    assert.match(tg.text, /Checkout down/);
  });

  test("the ack link's GET page doesn't acknowledge; its POST (ntfy action) does", async () => {
    const url = ntfy.actions[0].url.replace(/^https?:\/\/[^/]+/, w.base);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(await page.text(), /<form method="post"/);
    assert.equal(w.sql(`SELECT acked_at FROM pending_alerts`)[0].acked_at, null);

    const res = await fetch(url, { method: "POST" });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ack.by, "Ops");
    assert.ok(w.sql(`SELECT acked_at FROM pending_alerts`)[0].acked_at);
    const again = await (await fetch(url, { method: "POST" })).json();
    assert.equal(again.alreadyAcked, true);
  });

  test("forged or tampered ack tokens are refused", async () => {
    const t = new URL(ntfy.actions[0].url).searchParams.get("t");
    for (const bad of ["nope", `${t}x`, t.replace(/^./, (c) => (c === "e" ? "f" : "e"))]) {
      const res = await fetch(`${w.base}/api/push/ack`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: bad }) });
      assert.equal(res.status, 403);
    }
    // A session token isn't an ack token, and an ack token isn't a session token.
    const asSession = await fetch(`${w.base}/api/channels`, { headers: { Authorization: `Bearer ${t}` } });
    assert.equal(asSession.status, 401);
  });
});

describe("reminders and routing rules", () => {
  test("an unacknowledged critical alert re-pushes everywhere; the web push form-POST ack stops it", async () => {
    got.length = 0;
    await hook({ title: "DB down", severity: "critical", key: "db" });
    await until(() => got.some((r) => r.url === "/push/abc"));
    const msgId = w.sql(`SELECT message_id FROM pending_alerts WHERE title = 'DB down'`)[0].message_id;
    got.length = 0;
    w.sql(`UPDATE pending_alerts SET last_notified = 0 WHERE message_id = '${msgId}'`);
    await w.tick();
    await until(() => got.some((r) => r.url === "/push/abc") && got.some((r) => r.url === "/") && got.some((r) => r.url.includes("/sendMessage")));
    const payload = await decryptPush(got.find((r) => r.url === "/push/abc").body);
    assert.match(payload.title, /^Reminder 1: /);
    assert.equal(payload.tag, msgId, "same tag: replaces the first notification");
    assert.match(JSON.parse(got.find((r) => r.url === "/").body).title, /🔴 Reminder 1: DB down/);

    const res = await fetch(`${w.base}/api/push/ack`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: payload.ackToken }) });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Acknowledged/);
    assert.ok(w.sql(`SELECT acked_at FROM pending_alerts WHERE message_id = '${msgId}'`)[0].acked_at);
  });

  test("warnings skip critical-only routes; info alerts and chat skip routes entirely", async () => {
    got.length = 0;
    await hook({ title: "Disk 85%", severity: "warning", key: "disk" });
    await until(() => got.some((r) => r.url === "/"));
    await sleep(500);
    assert.ok(!got.some((r) => r.url.includes("/sendMessage")), "Telegram is critical-only");
    got.length = 0;
    await hook({ title: "Deployed v2", severity: "info" });
    await until(() => got.some((r) => r.url === "/push/abc"));
    await sleep(500);
    assert.ok(!got.some((r) => r.url === "/" || r.url.includes("/sendMessage")));
    assert.equal((await decryptPush(got.find((r) => r.url === "/push/abc").body)).ackToken, null);
  });

  test("an agent's update reaches routes; one that's down for a moment gets it later, the others don't get it twice", async () => {
    const { secret } = await w.api("/api/workspaces/default/tokens", { token: owner.token, json: { name: "Claude", scopes: ["incidents:read", "incidents:write"], channelIds: [ch] } });
    const [{ id }] = w.sql(`SELECT id FROM incidents WHERE title = 'Disk 85%'`);
    got.length = 0;
    down.add("/");
    const res = await fetch(`${w.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "post_incident_update", arguments: { incident_id: id, text: "Old logs fill the disk" } } }),
    });
    const answer = await res.json();
    assert.ok(answer.result && !answer.result.isError, JSON.stringify(answer));
    await until(() => got.some((r) => r.url === "/") && got.some((r) => r.url === "/push/abc"));
    down.clear();
    await until(() => got.filter((r) => r.url === "/").length === 2, 30_000); // after 10 seconds
    const retried = JSON.parse(got.filter((r) => r.url === "/")[1].body);
    assert.equal(retried.priority, 3);
    assert.match(retried.message, /Old logs fill the disk/);
    assert.equal(retried.actions, undefined);
    assert.equal(got.filter((r) => r.url === "/push/abc").length, 1);
  });

  test("expired subscriptions are removed; the test button reports what was sent", async () => {
    const keys = { p256dh: b64url(uaPublic), auth: b64url(authSecret) };
    await w.api("/api/push/web/subscribe", { token: owner.token, json: { endpoint: `${sinkOrigin}/push/gone`, keys } });
    const r = await w.api("/api/push/test", { token: owner.token, method: "POST" });
    assert.deepEqual(r.webPush, { sent: 1, failed: 1 });
    assert.deepEqual(r.routes, { sent: 2, failed: 0 });
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM web_push_subscriptions WHERE endpoint LIKE '%/push/gone'`)[0].n, 0);
  });

  test("signing out stops that browser's notifications", async () => {
    w.sql(`UPDATE sessions SET revoked_at = ${Date.now()}`);
    got.length = 0;
    await hook({ title: "After sign-out", severity: "critical", key: "so" });
    await until(() => got.some((r) => r.url === "/"));
    await sleep(500);
    assert.ok(!got.some((r) => r.url.startsWith("/push/")), "no web push to a signed-out session");
  });
});
