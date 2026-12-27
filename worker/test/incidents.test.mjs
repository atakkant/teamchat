// Incidents: opening, folding repeats, escalation, acknowledge, resolve, and what tokens see.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { invitePerson, signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, owner, mia, ch, other, sock, hookUrl;
const hook = (body) => fetch(hookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const alertMsgs = () => sock.frames.filter((f) => f.type === "message" && f.message.alert).map((f) => f.message);
const incidents = (status = "all") => w.api(`/api/channels/${ch}/incidents?status=${status}`, { token: owner.token }).then((r) => r.incidents);
const byTitle = async (title) => (await incidents()).find((i) => i.title === title);

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  mia = await invitePerson(w, owner, "default", { name: "Mia" });
  ch = (await w.api("/api/channels", { token: owner.token, json: { name: "prod", kind: "private" } })).channel.id;
  other = (await w.api("/api/channels", { token: owner.token, json: { name: "staging", kind: "private" } })).channel.id;
  await w.api(`/api/channels/${ch}/settings`, { token: owner.token, json: { notify: "all" } });
  sock = await w.connect(owner.token, ch);
  hookUrl = (await w.api(`/api/channels/${ch}/webhooks`, { token: owner.token, json: { name: "Shop" } })).url;
});
after(() => {
  sock?.ws.close();
  w?.stop();
});

describe("incidents from alerts", () => {
  test("a critical alert opens an incident; its message is the card", async () => {
    await hook({ title: "Checkout 500s", text: "TypeError in pay()", severity: "critical", key: "checkout", password: "hunter22" });
    const msg = (await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Checkout 500s")).message;
    const inc = await byTitle("Checkout 500s");
    assert.equal(inc.status, "open");
    assert.equal(inc.severity, "critical");
    assert.equal(inc.alertCount, 1);
    assert.equal(inc.messageId, msg.id);
    assert.equal(msg.alert.incidentId, inc.id);
    assert.deepEqual(inc.source, { type: "webhook", name: "Shop", id: inc.source.id });
    assert.equal(w.sql(`SELECT incident_id FROM pending_alerts WHERE message_id = '${msg.id}'`)[0].incident_id, inc.id);
  });

  test("repeats fold into the open incident: no new message, no new reminder", async () => {
    const before = alertMsgs().length;
    for (let i = 0; i < 3; i++) await hook({ title: "Checkout 500s", severity: "critical", key: "checkout" });
    await sock.waitFor((f) => f.type === "incident" && f.incident.alertCount === 4);
    assert.equal(alertMsgs().length, before, "no new alert messages");
    assert.equal((await byTitle("Checkout 500s")).alertCount, 4);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts`)[0].n, 1);
  });

  test("the stored payload is redacted", async () => {
    const inc = await byTitle("Checkout 500s");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    const first = incident.timeline[0];
    assert.equal(first.type, "alert");
    assert.match(first.data.payload, /\[REDACTED\]/);
    assert.ok(!JSON.stringify(incident).includes("hunter22"));
    assert.equal(incident.timeline.filter((e) => e.type === "repeat").length, 3);
  });

  test("a warning that turns critical posts again; info alerts don't open incidents", async () => {
    await hook({ title: "Disk 85%", severity: "warning", key: "disk" });
    await hook({ title: "FYI deploy", severity: "info" });
    await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "FYI deploy");
    const before = alertMsgs().length;
    await hook({ title: "Disk 99%", severity: "critical", key: "disk" });
    await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Disk 99%");
    assert.equal(alertMsgs().length, before + 1);
    const disk = await byTitle("Disk 85%");
    assert.equal(disk.severity, "critical");
    assert.equal(disk.alertCount, 2);
    assert.equal(await byTitle("FYI deploy"), undefined);
  });

  test("acknowledging the alert message acknowledges the incident", async () => {
    const disk = await byTitle("Disk 85%");
    await w.api(`/api/channels/${ch}/messages/${disk.messageId}/ack`, { token: mia.token, method: "POST" }).catch(() => {});
    // Mia isn't in the private channel, so that was refused; the owner acks instead.
    assert.equal((await byTitle("Disk 85%")).status, "open");
    await w.api(`/api/channels/${ch}/messages/${disk.messageId}/ack`, { token: owner.token, method: "POST" });
    const after = await byTitle("Disk 85%");
    assert.equal(after.status, "acknowledged");
    assert.equal(after.acknowledgedBy, "Ops");
    const open = w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE incident_id = '${disk.id}' AND acked_at IS NULL`)[0].n;
    assert.equal(open, 0, "the escalation's reminder stopped too");
  });

  test("a RESOLVED alert with the key resolves the incident and marks its card", async () => {
    const inc = await byTitle("Checkout 500s");
    await hook({ title: "Checkout ok", severity: "resolved", key: "checkout" });
    await sock.waitFor((f) => f.type === "ack" && f.id === inc.messageId);
    const done = await byTitle("Checkout 500s");
    assert.equal(done.status, "resolved");
    assert.equal(done.resolvedBy, "resolved automatically");
    // The same alert later opens a fresh incident.
    await hook({ title: "Checkout 500s", severity: "critical", key: "checkout" });
    await sleep(400);
    assert.equal((await incidents()).filter((i) => i.title === "Checkout 500s").length, 2);
  });

  test("people can post updates and resolve; non-members can't see the incident", async () => {
    const inc = (await incidents("open")).find((i) => i.title === "Checkout 500s");
    assert.equal((await w.api(`/api/incidents/${inc.id}`, { token: mia.token, raw: true })).status, 403);
    await w.api(`/api/incidents/${inc.id}/updates`, { token: owner.token, json: { text: "Rolling back v42" } });
    await sock.waitFor((f) => f.type === "message" && f.message.text.includes("Rolling back v42"));
    const r = await w.api(`/api/incidents/${inc.id}/resolve`, { token: owner.token, json: { note: "Rolled back" } });
    assert.equal(r.incident.status, "resolved");
    assert.equal(r.incident.resolvedBy, "Ops");
    assert.equal((await w.api(`/api/incidents/${inc.id}/resolve`, { token: owner.token, json: {}, raw: true })).status, 409);
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.deepEqual(incident.timeline.map((e) => e.type), ["alert", "update", "resolve"]);
  });
});

describe("alerts without a key", () => {
  let url;
  const send = (title, severity = "critical") =>
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, severity }) });
  const mine = async (status = "open") => (await incidents(status)).filter((i) => i.source.name === "Keyless");
  const titles = ["Newsletter job slow", "DATABASE DOWN", "Payments failing"];

  test("different titles give a message, an incident and a reminder each", async () => {
    url = (await w.api(`/api/channels/${ch}/webhooks`, { token: owner.token, json: { name: "Keyless" } })).url;
    for (const t of titles) await send(t);
    for (const t of titles) await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === t);
    const list = await mine();
    assert.deepEqual(list.map((i) => i.title).sort(), [...titles].sort());
    assert.ok(list.every((i) => i.alertCount === 1 && i.key === null));
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE source_name = 'Keyless' AND acked_at IS NULL`)[0].n, 3);
  });

  test("the same title again folds; a keyless RESOLVED closes them all", async () => {
    await send("Database down");
    const db = (await mine()).find((i) => i.title === "DATABASE DOWN");
    assert.equal(db.alertCount, 2);
    await send("Everything is fine", "resolved");
    assert.equal((await mine()).length, 0);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE source_name = 'Keyless' AND acked_at IS NULL`)[0].n, 0);
  });
});

describe("an incident that comes back", () => {
  const cards = () => alertMsgs().filter((m) => m.alert.title === "Queue stuck");
  const fire = () => hook({ title: "Queue stuck", severity: "critical", key: "queue" });
  const age = (ms) => {
    w.sql(`UPDATE incidents SET opened_at = opened_at - ${ms}, last_alert_at = last_alert_at - ${ms}, notified_at = notified_at - ${ms} WHERE title = 'Queue stuck'`);
  };

  test("acknowledged, quiet for 3 days, then firing again: a new message, reminder and an open incident", async () => {
    await fire();
    await sock.waitFor((f) => f.type === "message" && f.message.alert?.title === "Queue stuck");
    await w.api(`/api/channels/${ch}/messages/${cards()[0].id}/ack`, { token: owner.token, method: "POST" });
    await fire();
    assert.equal(cards().length, 1, "still within the quiet period");
    age(3 * 86400_000);
    await Promise.all([fire(), fire(), fire()]);
    await sleep(500);
    assert.equal(cards().length, 2, "one new message, however many arrived at once");
    const inc = await byTitle("Queue stuck");
    assert.deepEqual([inc.status, inc.acknowledgedBy, inc.messageId], ["open", null, cards()[1].id]);
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.equal(incident.timeline.filter((e) => e.type === "recurred").length, 1);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE incident_id = '${inc.id}' AND acked_at IS NULL`)[0].n, 1);
  });

  test("acknowledging any of its messages acknowledges the others", async () => {
    age(3 * 86400_000);
    await fire();
    await sleep(500);
    assert.equal(cards().length, 3);
    const inc = await byTitle("Queue stuck");
    await w.api(`/api/channels/${ch}/messages/${cards()[1].id}/ack`, { token: owner.token, method: "POST" });
    await sock.waitFor((f) => f.type === "ack" && f.id === cards()[2].id && f.ack.by === "Ops");
    assert.equal((await byTitle("Queue stuck")).status, "acknowledged");
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE incident_id = '${inc.id}' AND acked_at IS NULL`)[0].n, 0);
  });

  test("with no alert for a day, the cron resolves it", async () => {
    age(25 * 3600_000);
    await w.tick();
    const inc = await byTitle("Queue stuck");
    assert.equal(inc.status, "resolved");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.match(incident.timeline.at(-1).text, /automatically/);
  });
});

describe("an alert that can't be fully delivered", () => {
  // The reminder is stored after the message is, so refusing it fails the post half-way.
  const breakReminders = (on) =>
    w.sql(on ? `CREATE TRIGGER broken BEFORE INSERT ON pending_alerts BEGIN SELECT RAISE(ABORT, 'broken for this test'); END` : `DROP TRIGGER broken`);
  const fire = () => hook({ title: "Cache down", severity: "critical", key: "cache" });

  test("the webhook answers 503; the sender's retry finishes the job without a second message", async () => {
    breakReminders(true);
    const failed = await fire();
    breakReminders(false);
    assert.equal(failed.status, 503);
    assert.match((await failed.json()).error, /again/);
    assert.equal((await fire()).status, 200);
    await sleep(300);
    const cards = alertMsgs().filter((m) => m.alert.title === "Cache down");
    assert.equal(cards.length, 1);
    const inc = await byTitle("Cache down");
    assert.equal(inc.messageId, cards[0].id);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE incident_id = '${inc.id}'`)[0].n, 1);
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.deepEqual(incident.timeline.map((e) => e.type), ["alert"]);
  });
});

describe("incidents through API tokens", () => {
  let reader, writer, elsewhere, inc;
  before(async () => {
    const mk = async (name, scopes, channelIds) =>
      (await w.api("/api/workspaces/default/tokens", { token: owner.token, json: { name, scopes, channelIds } })).secret;
    reader = await mk("Reader", ["incidents:read"], [ch]);
    writer = await mk("Claude Code", ["incidents:read", "incidents:write"], [ch]);
    elsewhere = await mk("Staging bot", ["incidents:read", "incidents:write"], [other]);
    await hook({ title: "API latency", text: "p95 4s, token=abcdef123456", severity: "critical", key: "lat" });
    await sleep(400);
    inc = await byTitle("API latency");
  });

  test("a token lists and reads incidents in its channels, redacted", async () => {
    const list = await w.api("/api/v1/incidents", { token: reader });
    assert.ok(list.incidents.some((i) => i.id === inc.id && i.channel === "prod"));
    const { incident } = await w.api(`/api/v1/incidents/${inc.id}`, { token: reader });
    assert.equal(incident.title, "API latency");
    assert.ok(!JSON.stringify(incident).includes("abcdef123456"));
    const all = await w.api("/api/v1/incidents?status=all", { token: reader });
    assert.ok(all.incidents.length > list.incidents.length);
  });

  test("tokens for other channels get 404; read-only tokens get 403 on writes", async () => {
    assert.equal((await w.api(`/api/v1/incidents/${inc.id}`, { token: elsewhere, raw: true })).status, 404);
    assert.equal((await w.api("/api/v1/incidents", { token: elsewhere })).incidents.length, 0);
    assert.equal((await w.api(`/api/v1/incidents/${inc.id}/acknowledge`, { token: reader, method: "POST", raw: true })).status, 403);
    assert.equal((await w.api(`/api/v1/incidents/${inc.id}/acknowledge`, { token: elsewhere, method: "POST", raw: true })).status, 404);
  });

  test("an agent acknowledges, posts an update and resolves, shown as Agent (name)", async () => {
    const ack = await w.api(`/api/v1/incidents/${inc.id}/acknowledge`, { token: writer, method: "POST" });
    assert.equal(ack.incident.acknowledgedBy, "Agent (Claude Code)");
    await sock.waitFor((f) => f.type === "ack" && f.id === inc.messageId && f.ack.by === "Agent (Claude Code)");
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM pending_alerts WHERE incident_id = '${inc.id}' AND acked_at IS NULL`)[0].n, 0);

    await w.api(`/api/v1/incidents/${inc.id}/updates`, { token: writer, json: { text: "Slow query in /search; proposing an index." } });
    const upd = (await sock.waitFor((f) => f.type === "message" && f.message.text.includes("proposing an index"))).message;
    assert.equal(upd.userName, "Agent (Claude Code)");
    assert.match(upd.userId, /^bot:agent:/);
    assert.equal(upd.alert.severity, "info");
    assert.equal(upd.alert.incidentId, inc.id);

    const res = await w.api(`/api/v1/incidents/${inc.id}/resolve`, { token: writer, json: { note: "Index added after review" } });
    assert.equal(res.incident.status, "resolved");
    assert.equal(res.incident.resolvedBy, "Agent (Claude Code)");
    const { incident } = await w.api(`/api/v1/incidents/${inc.id}`, { token: reader });
    assert.deepEqual(incident.timeline.map((e) => e.type), ["alert", "ack", "update", "resolve"]);
  });
});

describe("monitor and heartbeat evidence", () => {
  test("a DOWN monitor's incident has the check result", async () => {
    await w.api(`/api/channels/${ch}/monitors`, { token: owner.token, json: { name: "Site", url: "http://example.invalid/" } });
    w.sql(`UPDATE monitors SET fail_count = 1, status = 'unknown', last_checked = NULL WHERE name = 'Site'`);
    let inc;
    for (let i = 0; i < 10 && !inc; i++) {
      await w.tick();
      inc = await byTitle("Site is DOWN");
    }
    assert.ok(inc, "the monitor went DOWN");
    assert.equal(inc.source.type, "monitor");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    const ev = incident.timeline[0].data.evidence;
    assert.equal(ev.url, "http://example.invalid/");
    assert.ok(ev.error);
    assert.equal(typeof ev.latencyMs, "number");
  });

  test("a heartbeat /fail stores the job output, redacted", async () => {
    const { url } = await w.api(`/api/channels/${ch}/heartbeats`, { token: owner.token, json: { name: "Backup", periodSec: 86400, graceSec: 1800 } });
    await fetch(`${url}/fail`, { method: "POST", body: "pg_dump failed\nPGPASSWORD=sup3rs3cret" });
    await sleep(400);
    const inc = await byTitle("Backup reported a failure");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.match(incident.timeline[0].data.payload, /pg_dump failed/);
    assert.ok(!JSON.stringify(incident).includes("sup3rs3cret"));
  });
});
