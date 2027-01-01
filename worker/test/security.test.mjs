// Fixes from the security audit: each test is the attack, and checks it no longer works.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { invitePerson, roomInWindow, signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, owner, mia;
before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Olga");
  mia = await invitePerson(w, owner, "default", { name: "Mia" });
});
after(() => w?.stop());

async function upload(token, channelId, name = "a.txt", type = "text/plain", body = "hello") {
  const form = new FormData();
  form.append("file", new Blob([body], { type }), name);
  const r = await fetch(`${w.base}/api/channels/${channelId}/files`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
  return (await r.json()).attachment;
}

describe("attachments come from the server, not the client", () => {
  test("a fake attachment is refused; a real one is described from the stored file", async () => {
    const fake = await w.api("/api/channels/general/messages", {
      token: mia.token,
      json: { text: "", attachment: { key: 42, name: "x".repeat(1000), evil: { nested: true } } },
      raw: true,
    });
    assert.equal(fake.status, 400, "empty message with a bogus attachment is rejected");

    const spoof = await w.api("/api/channels/general/messages", {
      token: mia.token,
      json: { text: "see file", attachment: { key: "general/00000000-0000-0000-0000-000000000000/x.png", name: "x.png", size: -1, contentType: "image/png" } },
    });
    assert.equal(spoof.message.attachment, null, "a key that was never uploaded is dropped");
    assert.match(spoof.notices[0], /couldn't be attached/);

    const real = await upload(mia.token, "general", "notes.txt");
    const sent = await w.api("/api/channels/general/messages", {
      token: mia.token,
      json: { text: "", attachment: { ...real, name: "invoice.exe", size: 999999999, contentType: "image/png", extra: 1 } },
    });
    assert.deepEqual(sent.message.attachment, { key: real.key, name: "notes.txt", size: 5, contentType: "text/plain" });
  });

  test("you can't attach someone else's upload or a file from another channel", async () => {
    const olgas = await upload(owner.token, "general");
    const r = await w.api("/api/channels/general/messages", { token: mia.token, json: { text: "mine now", attachment: { key: olgas.key } } });
    assert.equal(r.message.attachment, null);
    const { channel } = await w.api("/api/channels", { token: mia.token, json: { name: "side", kind: "public" } });
    const there = await upload(mia.token, channel.id);
    const r2 = await w.api("/api/channels/general/messages", { token: mia.token, json: { text: "x", attachment: { key: there.key } } });
    assert.equal(r2.message.attachment, null);
  });

  test("oversized messages are refused over HTTP and WebSocket", async () => {
    const r = await w.api("/api/channels/general/messages", { token: mia.token, json: { text: "x".repeat(40000) }, raw: true });
    assert.equal(r.status, 413);
    const s = await w.connect(mia.token, "general");
    s.send({ type: "send", text: "y".repeat(40000) });
    const err = await s.waitFor((f) => f.type === "error");
    assert.match(err.error, /too large/);
    s.ws.close();
  });
});

describe("signing out closes live connections", () => {
  test("logout and 'sign out everywhere else' close that session's sockets, not others", async () => {
    const login = () => w.api("/api/auth/login", { json: { email: mia.user.email, password: "password123" } });
    const phone = await login();
    const laptop = await login();
    const sPhone = await w.connect(phone.token, "general");
    const sLaptop = await w.connect(laptop.token, "general");
    const sMain = await w.connect(mia.token, "general");

    await w.api("/api/auth/logout", { token: phone.token, method: "POST" });
    assert.equal((await sPhone.closed).code, 4003, "the signed-out session's socket closes");
    await sleep(200);
    assert.equal(sLaptop.ws.readyState, WebSocket.OPEN, "other sessions stay connected");

    await w.api("/api/auth/sessions/revoke-others", { token: mia.token, method: "POST" });
    assert.equal((await sLaptop.closed).code, 4003);
    await sleep(200);
    assert.equal(sMain.ws.readyState, WebSocket.OPEN, "the device that asked stays connected");
    sMain.ws.close();
  });
});

describe("one workspace can't crowd out everyone else's monitoring", () => {
  test("monitors are capped per workspace, and blocked addresses are refused", async () => {
    const { workspace } = await w.api("/api/workspaces", { token: mia.token, json: { name: "Mia's lab" } });
    const general = w.sql(`SELECT general_channel_id AS id FROM workspaces WHERE id = '${workspace.id}'`)[0].id;
    const blocked = await w.api(`/api/channels/${general}/monitors`, { token: mia.token, json: { url: "http://169.254.169.254/latest" }, raw: true });
    assert.equal(blocked.status, 400);
    const self = await w.api(`/api/channels/${general}/monitors`, { token: mia.token, json: { url: `${w.base}/api/auth/config` }, raw: true });
    assert.equal(self.status, 400, "can't monitor the TeamChat server itself");

    const rows = Array.from({ length: 25 }, (_, i) => `('cap${i}', '${general}', 'm${i}', 'http://example.invalid/', '${mia.user.id}', 0)`);
    w.sql(`INSERT INTO monitors (id, channel_id, name, url, created_by, created_at) VALUES ${rows.join(",")}`);
    const over = await w.api(`/api/channels/${general}/monitors`, { token: mia.token, json: { url: "https://example.com" }, raw: true });
    assert.equal(over.status, 403);
    assert.match(over.data.error, /up to 25/);

    // Monitors stored before server_host existed get it filled in, so cron checks can refuse this server.
    await w.api(`/api/channels/${general}/monitors`, { token: mia.token });
    const hosts = w.sql(`SELECT DISTINCT server_host FROM monitors WHERE id LIKE 'cap%'`);
    assert.deepEqual(hosts, [{ server_host: new URL(w.base).hostname }]);
  });

  test("each cron run takes turns between workspaces", async () => {
    // 50 old monitors in two other workspaces, and one in the default workspace that was checked more recently.
    const ws2 = await w.api("/api/workspaces", { token: mia.token, json: { name: "Mia's other lab" } });
    const general2 = w.sql(`SELECT general_channel_id AS id FROM workspaces WHERE id = '${ws2.workspace.id}'`)[0].id;
    const rows = Array.from({ length: 25 }, (_, i) => `('flood${i}', '${general2}', 'f${i}', 'http://example.invalid/', '${mia.user.id}', 0)`);
    w.sql(`INSERT INTO monitors (id, channel_id, name, url, created_by, created_at) VALUES ${rows.join(",")}`);
    w.sql(`UPDATE monitors SET last_checked = 1`);
    w.sql(`INSERT INTO monitors (id, channel_id, name, url, created_by, created_at, last_checked) VALUES ('victim', 'general', 'Prod', 'http://example.invalid/', '${owner.user.id}', 0, 1000)`);
    await w.tick();
    let checked;
    for (let i = 0; i < 40 && !(checked > 1000); i++) {
      await sleep(250);
      checked = w.sql(`SELECT last_checked FROM monitors WHERE id = 'victim'`)[0].last_checked;
    }
    assert.ok(checked > 1000, "the default workspace's monitor was checked in the first run");
  });
});

describe("push tokens", () => {
  const tok = (s) => `ExponentPushToken[${s}]`;
  test("another account can't take over a device that's still signed in; signing out frees it", async () => {
    const login = () => w.api("/api/auth/login", { json: { email: mia.user.email, password: "password123" } });
    const miaPhone = await login();
    await w.api("/api/push/register", { token: miaPhone.token, json: { token: tok("phone-1") } });
    const steal = await w.api("/api/push/register", { token: owner.token, json: { token: tok("phone-1") }, raw: true });
    assert.equal(steal.status, 409);
    assert.equal(w.sql(`SELECT user_id FROM push_tokens WHERE token = '${tok("phone-1")}'`)[0].user_id, mia.user.id);

    await w.api("/api/auth/logout", { token: miaPhone.token, method: "POST" });
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM push_tokens WHERE token = '${tok("phone-1")}'`)[0].n, 0, "signing out removes the device's token");
    await w.api("/api/push/register", { token: owner.token, json: { token: tok("phone-1") } });
  });

  test("each person keeps at most 10 devices", async () => {
    for (let i = 0; i < 14; i++) await w.api("/api/push/register", { token: mia.token, json: { token: tok(`dev-${i}`) } });
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM push_tokens WHERE user_id = '${mia.user.id}'`)[0].n, 10);
    const bad = await w.api("/api/push/register", { token: mia.token, json: { token: tok("x".repeat(300)) }, raw: true });
    assert.equal(bad.status, 400);
  });
});

describe("webhooks", () => {
  test("invalid JSON is refused instead of being posted as an info alert", async () => {
    const hook = await w.api(`/api/channels/general/webhooks`, { token: owner.token, json: { name: "Agent" } });
    const post = (body, type = "application/json") => fetch(hook.url, { method: "POST", headers: { "Content-Type": type }, body });
    const bad = await post('{"severity":"critical","title":"Disk \u001b[31mfull"}');
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /isn't valid JSON/);
    const ok = await post(JSON.stringify({ severity: "critical", title: "Disk full" }));
    assert.equal((await ok.json()).severity, "critical");
    const big = await post("x".repeat(70 * 1024), "text/plain");
    assert.equal(big.status, 413);
  });
});

describe("owners", () => {
  test("two owners demoting each other at the same moment still leaves one owner", async () => {
    const { workspace } = await w.api("/api/workspaces", { token: owner.token, json: { name: "Race" } });
    const { code } = await w.api(`/api/workspaces/${workspace.id}/invites`, { token: owner.token, json: { role: "member" } });
    const bob = await w.api("/api/auth/signup", { json: { email: `bob${Date.now()}@example.com`, name: "Bob", password: "password123", invite: code } });
    await w.api(`/api/workspaces/${workspace.id}/members/${bob.user.id}`, { token: owner.token, json: { role: "owner" } });
    for (let round = 0; round < 3; round++) {
      await Promise.all([
        w.api(`/api/workspaces/${workspace.id}/members/${bob.user.id}`, { token: owner.token, json: { role: "member" }, raw: true }),
        w.api(`/api/workspaces/${workspace.id}/members/${owner.user.id}`, { token: bob.token, json: { role: "member" }, raw: true }),
      ]);
      const owners = w.sql(`SELECT user_id FROM workspace_members WHERE workspace_id = '${workspace.id}' AND role = 'owner'`);
      assert.equal(owners.length, 1, "exactly one owner is left");
      const remaining = owners[0].user_id === owner.user.id ? [owner, bob] : [bob, owner];
      await w.api(`/api/workspaces/${workspace.id}/members/${remaining[1].user.id}`, { token: remaining[0].token, json: { role: "owner" } });
    }
  });
});

describe("sign-in", () => {
  test("wrong passwords from elsewhere don't lock the real person out", async () => {
    await roomInWindow(15 * 60_000);
    const victim = await invitePerson(w, owner, "default", { name: "Vic" });
    const attempt = (password, ip) =>
      w.api("/api/auth/login", { json: { email: victim.user.email, password }, headers: { "CF-Connecting-IP": ip }, raw: true });
    for (let i = 0; i < 10; i++) assert.equal((await attempt("wrong-password", "203.0.113.9")).status, 401);
    assert.equal((await attempt("wrong-password", "203.0.113.9")).status, 429, "the guesser is stopped");
    assert.equal((await attempt("password123", "198.51.100.7")).status, 200, "the real person can still sign in");
  });

  test("changing your password signs out every other session", async () => {
    const pat = await invitePerson(w, owner, "default", { name: "Pam" });
    const other = await w.api("/api/auth/login", { json: { email: pat.user.email, password: "password123" } });
    const wrong = await w.api("/api/auth/password", { token: pat.token, json: { current: "nope", password: "new-password-1" }, raw: true });
    assert.equal(wrong.status, 400);
    await w.api("/api/auth/password", { token: pat.token, json: { current: "password123", password: "new-password-1" } });
    assert.equal((await w.api("/api/me", { token: other.token, raw: true })).status, 401);
    assert.equal((await w.api("/api/me", { token: pat.token, raw: true })).status, 200);
    assert.equal((await w.api("/api/auth/login", { json: { email: pat.user.email, password: "new-password-1" }, raw: true })).status, 200);
  });
});

describe("limits", () => {
  test("history can't be fetched all at once with a negative limit", async () => {
    const r = await w.api("/api/channels/general/messages?limit=-1", { token: mia.token });
    assert.ok(r.messages.length <= 1, "limit is clamped to at least 1");
    const r2 = await w.api("/api/channels/general/messages?limit=abc&before=xyz", { token: mia.token });
    assert.ok(r2.messages.length > 0, "bad values fall back to the defaults");
  });

  test("a person can't flood the channel or keep notifying everyone", async () => {
    const { channel } = await w.api("/api/channels", { token: owner.token, json: { name: "flood", kind: "public" } });
    const post = (text) => w.api(`/api/channels/${channel.id}/messages`, { token: owner.token, json: { text }, raw: true });
    for (let i = 0; i < 3; i++) assert.equal((await post(`@channel standup ${i}`)).status, 200);
    const fourth = await post("@channel one more");
    assert.equal(fourth.status, 429);
    assert.match(fourth.data.error, /3 times/);
    const statuses = [];
    for (let i = 0; i < 25; i++) statuses.push((await post(`msg ${i}`)).status);
    assert.ok(statuses.includes(429), "more than 20 messages in 10 seconds are refused");
  });

  test("file links stop working when the session that made them signs out", async () => {
    const s = await w.api("/api/auth/login", { json: { email: mia.user.email, password: "password123" } });
    const file = await upload(s.token, "general");
    const { url } = await w.api("/api/files/link", { token: s.token, json: { key: file.key } });
    assert.equal((await fetch(url)).status, 200);
    await w.api("/api/auth/logout", { token: s.token, method: "POST" });
    assert.equal((await fetch(url)).status, 403);
  });
});
