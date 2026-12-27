// Browser webhooks: their URL is public, so the server limits what they can do.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, owner, ch, sock;
const create = (json) => w.api(`/api/channels/${ch}/webhooks`, { token: owner.token, json, raw: true });
const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "text/plain", ...headers }, body: JSON.stringify(body) });
const incidents = async (source) =>
  (await w.api(`/api/channels/${ch}/incidents?status=all`, { token: owner.token })).incidents.filter((i) => i.source.name === source);

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  ch = (await w.api("/api/channels", { token: owner.token, json: { name: "prod", kind: "private" } })).channel.id;
  sock = await w.connect(owner.token, ch);
});
after(() => {
  sock?.ws.close();
  w?.stop();
});

describe("browser webhooks", () => {
  let browser, server;

  test("a webhook is for a server unless it's made for a browser", async () => {
    server = (await create({ name: "API" })).data;
    browser = (await create({ name: "Site", type: "browser" })).data;
    assert.equal(server.webhook.type, "server");
    assert.equal(browser.webhook.type, "browser");
    assert.equal((await create({ name: "X", type: "admin" })).status, 400);
    const { webhooks } = await w.api(`/api/channels/${ch}/webhooks`, { token: owner.token });
    assert.deepEqual(webhooks.map((h) => [h.name, h.type]), [["API", "server"], ["Site", "browser"]]);
  });

  test("critical is lowered to warning, so it never starts reminders", async () => {
    const res = await post(browser.url, { title: "Page me", severity: "critical", key: "k" });
    assert.deepEqual(await res.json(), { ok: true, severity: "warning" });
    const msg = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Page me")).message;
    assert.equal(msg.alert.severity, "warning");
    // The same through a payload another tool would send.
    await post(browser.url, { status: "firing", title: "Fake Alertmanager", alerts: [{ status: "firing", labels: { severity: "critical" } }] }, { "Content-Type": "application/json" });
    await post(browser.url, { title: "Page me", severity: "critical", key: "k" });
    const list = await incidents("Site");
    assert.equal(list.length, 2);
    assert.ok(list.every((i) => i.severity === "warning"));
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts`)[0].n, 0);
  });

  test("resolved is ignored, with or without a key", async () => {
    const messages = sock.frames.filter((f) => f.type === "message").length;
    for (const body of [{ title: "ok", severity: "resolved" }, { title: "ok", severity: "resolved", key: "k" }]) {
      const res = await post(browser.url, body);
      assert.equal(res.status, 200);
      assert.match((await res.json()).ignored, /browser/);
    }
    await sleep(300);
    assert.ok((await incidents("Site")).every((i) => i.status === "open"));
    assert.equal(sock.frames.filter((f) => f.type === "message").length, messages);
  });

  test("only so many new incidents an hour; known ones still count their repeats", async () => {
    const id = browser.webhook.id;
    const window = Math.floor(Date.now() / 3600_000);
    for (const wn of [window, window + 1]) {
      w.sql(`INSERT OR REPLACE INTO rate_limits (key, count, expires_at) VALUES ('hook-new:${id}:${wn}', 20, ${(wn + 1) * 3600_000})`);
    }
    assert.equal((await post(browser.url, { title: "One too many", severity: "warning" })).status, 429);
    assert.equal((await post(browser.url, { title: "Chatter", severity: "info" })).status, 429, "info messages count too");
    assert.equal((await post(browser.url, { title: "Page me", severity: "warning", key: "k" })).status, 200);
    const list = await incidents("Site");
    assert.equal(list.length, 2);
    assert.equal(list.find((i) => i.title === "Page me").alertCount, 3);
  });

  test("20 alerts a minute, then 429", async () => {
    const { url } = (await create({ name: "Busy", type: "browser" })).data;
    const codes = [];
    for (let i = 0; i < 45; i++) codes.push((await post(url, { title: "Same", severity: "warning" })).status);
    // 45 posts can span two one-minute windows, so at most 40 get through.
    const ok = codes.filter((c) => c === 200).length;
    assert.ok(ok === 20 || (ok > 20 && ok <= 40), `${ok} accepted`);
    assert.ok(codes.includes(429));
  });

  test("server webhooks are unchanged", async () => {
    await post(server.url, { title: "DB down", severity: "critical", key: "db" });
    await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "DB down");
    assert.equal((await incidents("API"))[0].severity, "critical");
    for (let i = 0; i < 25; i++) assert.equal((await post(server.url, { title: `Problem ${"abcdefghijklmnopqrstuvwxyz"[i]}`, severity: "warning" })).status, 200);
    await post(server.url, { title: "ok", severity: "resolved" });
    assert.ok((await incidents("API")).every((i) => i.status === "resolved"));
  });
});
