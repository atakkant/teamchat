// Webhook alerts, acknowledge, reminders and heartbeats.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, owner, channelId, sock, hookUrl;
const hook = (body) => fetch(hookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const alerts = () => sock.frames.filter((f) => f.type === "message" && f.message.alert).map((f) => f.message);
const pending = (id) => w.sql(`SELECT * FROM pending_alerts WHERE message_id = '${id}'`)[0];

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  channelId = (await w.api("/api/channels", { token: owner.token, json: { name: "prod", kind: "private" } })).channel.id;
  sock = await w.connect(owner.token, channelId);
  hookUrl = (await w.api(`/api/channels/${channelId}/webhooks`, { token: owner.token, json: { name: "Prod" } })).url;
});
after(() => {
  sock?.ws.close();
  w?.stop();
});

describe("webhook alerts and acknowledge", () => {
  let critical;

  test("a critical alert is posted and waits for someone to acknowledge it", async () => {
    const r = await hook({ title: "DB down", text: "connection refused", severity: "critical", key: "db" });
    assert.equal(r.status, 200);
    critical = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "DB down")).message;
    assert.equal(critical.alert.key, "db");
    assert.equal(pending(critical.id).acked_at, null);
  });

  test("info and warning alerts don't send reminders", async () => {
    await hook({ title: "FYI", severity: "info" });
    await hook({ title: "Disk 91%", severity: "warning" });
    await sleep(400);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts`)[0].n, 1);
  });

  test("the reminder is re-sent after 5 minutes, not before", async () => {
    await w.tick();
    assert.equal(pending(critical.id).repeats, 0);
    w.sql(`UPDATE pending_alerts SET last_notified = ${Date.now() - 6 * 60_000} WHERE message_id = '${critical.id}'`);
    await w.tick();
    assert.equal(pending(critical.id).repeats, 1);
  });

  test("acknowledging stops the reminders and tells everyone who's on it", async () => {
    const r = await w.api(`/api/channels/${channelId}/messages/${critical.id}/ack`, { token: owner.token, method: "POST" });
    assert.equal(r.ack.by, "Ops");
    await sock.waitFor((f) => f.type === "ack" && f.id === critical.id);
    w.sql(`UPDATE pending_alerts SET last_notified = 0 WHERE message_id = '${critical.id}'`);
    await w.tick();
    assert.equal(pending(critical.id).repeats, 1);
    const again = await w.api(`/api/channels/${channelId}/messages/${critical.id}/ack`, { token: owner.token, method: "POST" });
    assert.equal(again.alreadyAcked, true);
  });

  test("a RESOLVED alert with the same key closes the open one; other keys stay open", async () => {
    await hook({ title: "API 5xx", severity: "critical", key: "api" });
    await hook({ title: "Redis down", severity: "critical", key: "redis" });
    const redis = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Redis down")).message;
    const api5 = alerts().find((m) => m.alert.title === "API 5xx");
    await hook({ title: "API ok", severity: "resolved", key: "api" });
    await sock.waitFor((f) => f.type === "ack" && f.id === api5.id && f.ack.by === "resolved automatically");
    assert.equal(pending(redis.id).acked_at, null);
  });

  test("only critical and warning alerts can be acknowledged", async () => {
    const info = alerts().find((m) => m.alert.severity === "info");
    const r = await w.api(`/api/channels/${channelId}/messages/${info.id}/ack`, { token: owner.token, method: "POST", raw: true });
    assert.equal(r.status, 400);
  });

  test("unknown webhook URLs and oversized payloads are rejected", async () => {
    assert.equal((await fetch(`${w.base}/api/hooks/not-a-real-token-1234567890`, { method: "POST", body: "{}" })).status, 404);
    const big = await fetch(hookUrl, { method: "POST", body: "x".repeat(70_000) });
    assert.equal(big.status, 413);
  });
});

describe("heartbeats", () => {
  let id, url;

  test("a ping marks it up", async () => {
    const created = await w.api(`/api/channels/${channelId}/heartbeats`, { token: owner.token, json: { name: "Backup", periodSec: 86400, graceSec: 1800 } });
    ({ url } = created);
    id = created.heartbeat.id;
    assert.equal((await fetch(url)).status, 200);
    const { heartbeats } = await w.api(`/api/channels/${channelId}/heartbeats`, { token: owner.token });
    assert.equal(heartbeats.find((h) => h.id === id).status, "up");
  });

  test("a missed check-in posts a critical alert; the next ping resolves it", async () => {
    w.sql(`UPDATE heartbeats SET last_ping = ${Date.now() - 25 * 3600_000} WHERE id = '${id}'`);
    await w.tick();
    const late = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Backup missed its check-in", 15000)).message;
    assert.equal(late.alert.severity, "critical");
    assert.equal(late.alert.title, "Backup missed its check-in");
    await fetch(url);
    await sock.waitFor((f) => f.type === "ack" && f.id === late.id && f.ack.by === "resolved automatically");
    // The resolved message can arrive just after the acknowledgement.
    await sock.waitFor((f) => f.type === "message" && f.message.userName === "Heartbeat" && f.message.alert?.severity === "resolved");
  });

  test("/fail reports a failure right away, with the job's output", async () => {
    await fetch(`${url}/fail`, { method: "POST", body: "pg_dump: connection refused" });
    const failed = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Backup reported a failure")).message;
    assert.ok(failed.text.includes("pg_dump: connection refused"));
  });
});
