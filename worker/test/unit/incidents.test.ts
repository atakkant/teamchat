import assert from "node:assert/strict";
import { test } from "node:test";
import { postAlert, runMonitors } from "../../src/alerts";
import { checkHeartbeats } from "../../src/heartbeats";
import { AlertDeliveryError, acknowledgeIncident, autoResolveIncidents, getIncident, summarize } from "../../src/incidents";
import { runReminders } from "../../src/notify";
import { registerTriage } from "../../src/triage";
import type { Severity } from "../../src/types";
import { fakeEnv } from "./fake-env";

type Fake = ReturnType<typeof fakeEnv>;
const HOOK = { id: "hook:h1", name: "Shop" };
const send = (f: Fake, title: string, severity: Severity = "critical", key: string | null = null, bot = HOOK) =>
  postAlert(f.env, "prod", bot, { severity, title, source: bot.name, key }, "details");
const open = (f: Fake) => f.sql(`SELECT * FROM incidents WHERE status != 'resolved' ORDER BY opened_at, rowid`);

test("different alerts without a key open different incidents", async () => {
  const f = fakeEnv();
  for (const t of ["Newsletter job slow", "DATABASE DOWN", "Payments failing"]) await send(f, t);
  assert.deepEqual(f.posts.map((p) => p.alert!.title), ["Newsletter job slow", "DATABASE DOWN", "Payments failing"]);
  assert.equal(open(f).length, 3);
  assert.equal(f.sql(`SELECT * FROM pending_alerts`).length, 3);
});

test("the same title without a key folds, whatever its case, numbers and ids", async () => {
  const f = fakeEnv();
  await send(f, "Job 1841 failed for order 3f2a9c1b77de4410");
  await send(f, "job 1842 failed for  order 99ab01cd23ef4567");
  await send(f, "Job 7 failed for order 123E4567-e89b-12d3-a456-426614174000 ");
  assert.equal(f.posts.length, 1);
  assert.equal(open(f)[0].alert_count, 3);
});

test("a key sent by the caller can't collide with a derived one, and derived keys aren't shown", async () => {
  const f = fakeEnv();
  await send(f, "Database down");
  const derived = open(f)[0].group_key as string;
  await send(f, "Something else", "critical", derived);
  await send(f, "Third", "critical", `~key:${derived}`);
  const rows = open(f);
  assert.equal(rows.length, 3);
  const keys = await Promise.all(rows.map(async (r) => summarize((await getIncident(f.env, r.id as string))!).key));
  assert.deepEqual(keys, [null, derived, `~key:${derived}`]);
  await send(f, "ok", "resolved", derived);
  assert.deepEqual(open(f).map((r) => r.title), ["Database down", "Third"]);
});

test("a RESOLVED without a key closes every open incident from that webhook, and only that webhook", async () => {
  const f = fakeEnv();
  await send(f, "A is broken");
  await send(f, "B is broken", "warning");
  await send(f, "C is broken", "critical", "c");
  await send(f, "Other", "critical", null, { id: "hook:h2", name: "Other" });
  await send(f, "All good", "resolved");
  assert.deepEqual(open(f).map((r) => r.title), ["Other"]);
  assert.equal(f.sql(`SELECT * FROM pending_alerts WHERE acked_at IS NULL`).length, 1);
});

test("monitors and heartbeats keep one incident per source, whatever the title says", async () => {
  const f = fakeEnv();
  const beat = { id: "heartbeat:b1", name: "Heartbeat" };
  await send(f, "Backup missed its check-in", "critical", null, beat);
  await send(f, "Backup reported a failure", "critical", null, beat);
  assert.equal(open(f).length, 1);
  assert.equal(open(f)[0].alert_count, 2);
  const mon = { id: "monitor:m1", name: "Uptime monitor" };
  await send(f, "Site is DOWN", "critical", null, mon);
  await send(f, "Site is back up", "resolved", null, mon);
  assert.deepEqual(open(f).map((r) => r.source_type), ["heartbeat"]);
});

// ---------- Recurrence, slow repeats and auto-resolve ----------

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const events = (f: Fake, type: string) => f.sql(`SELECT * FROM incident_events WHERE type = ?`, type);
const reminders = (f: Fake) => f.sql(`SELECT * FROM pending_alerts WHERE acked_at IS NULL`);
/** Pretends everything so far happened this much earlier. */
function age(f: Fake, ms: number) {
  f.sql(`UPDATE incidents SET opened_at = opened_at - ?1, last_alert_at = last_alert_at - ?1, notified_at = notified_at - ?1`.replaceAll("?1", String(ms)));
  f.sql(`UPDATE pending_alerts SET created_at = created_at - ${ms}, last_notified = last_notified - ${ms}`);
}
const acknowledge = async (f: Fake) => acknowledgeIncident(f.env, (await getIncident(f.env, open(f)[0].id as string))!, "Ops");

test("a repeat within the quiet period folds silently, acknowledged or not", async () => {
  const f = fakeEnv();
  await send(f, "DB down", "critical", "db");
  age(f, 59 * MIN);
  await send(f, "DB down", "critical", "db");
  await acknowledge(f);
  age(f, 59 * MIN);
  await send(f, "DB down", "critical", "db");
  assert.equal(f.posts.length, 1);
  assert.equal(open(f)[0].status, "acknowledged");
  assert.equal(open(f)[0].alert_count, 3);
});

test("an acknowledged incident that fires again after the quiet period reopens and notifies", async () => {
  const f = fakeEnv();
  await send(f, "DB down", "critical", "db");
  await acknowledge(f);
  assert.equal(reminders(f).length, 0);
  age(f, 3 * DAY);
  await send(f, "DB down", "critical", "db");
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].alert!.severity, "critical");
  const [inc] = open(f);
  assert.deepEqual([inc.status, inc.acked_at, inc.acked_by, inc.message_id], ["open", null, null, f.posts[1].id]);
  assert.deepEqual(reminders(f).map((r) => r.message_id), [f.posts[1].id]);
  assert.equal(events(f, "recurred").length, 1);
  await send(f, "DB down", "critical", "db");
  assert.equal(f.posts.length, 2, "the next repeat folds again");
});

test("a warning that comes back after the quiet period notifies, without reminders", async () => {
  const f = fakeEnv();
  await send(f, "Disk 80%", "warning", "disk");
  age(f, 2 * 60 * MIN);
  await send(f, "Disk 81%", "warning", "disk");
  assert.equal(f.posts.length, 2);
  assert.equal(reminders(f).length, 0);
});

test("two repeats at the same moment after the quiet period notify once", async () => {
  const f = fakeEnv();
  await send(f, "DB down", "critical", "db");
  await acknowledge(f);
  age(f, 3 * DAY);
  await Promise.all([1, 2, 3, 4].map(() => send(f, "DB down", "critical", "db")));
  assert.equal(f.posts.length, 2);
  assert.equal(reminders(f).length, 1);
  assert.equal(events(f, "recurred").length, 1);
  assert.equal(open(f)[0].alert_count, 5);
});

test("an unacknowledged critical incident that never goes quiet notifies hourly once its reminders end", async () => {
  const f = fakeEnv();
  const fire = async (minutes: number) => {
    for (let i = 0; i < minutes; i += 10) {
      age(f, 10 * MIN);
      await send(f, "DB down", "critical", "db");
    }
  };
  await send(f, "DB down", "critical", "db");
  await fire(120);
  assert.equal(f.posts.length, 1, "its reminders are still running");
  f.sql(`UPDATE pending_alerts SET repeats = 12, last_notified = ${Date.now()}`);
  await fire(50);
  assert.equal(f.posts.length, 1);
  await fire(10);
  assert.equal(f.posts.length, 2, "an hour after the last reminder");
  assert.equal(f.posts[1].remind, false, "one push, not another hour of reminders");
  assert.equal(events(f, "still_firing").length, 1);
  await fire(120);
  assert.equal(f.posts.length, 4);
  await acknowledge(f);
  await fire(180);
  assert.equal(f.posts.length, 4, "acknowledged: someone is on it");
});

test("the quiet period and the slow repeat are configurable", async () => {
  const f = fakeEnv({ ALERT_QUIET_MINUTES: "10", ALERT_RENOTIFY_MINUTES: "nonsense" });
  await send(f, "DB down", "critical", "db");
  age(f, 11 * MIN);
  await send(f, "DB down", "critical", "db");
  assert.equal(f.posts.length, 2);
});

test("only webhook incidents with no alert for 24 hours are resolved automatically", async () => {
  const f = fakeEnv();
  await send(f, "Old", "critical", "old");
  await send(f, "Acked", "critical", "acked");
  await send(f, "Site is DOWN", "critical", null, { id: "monitor:m1", name: "Uptime monitor" });
  await send(f, "Backup missed its check-in", "critical", null, { id: "heartbeat:b1", name: "Heartbeat" });
  f.sql(`UPDATE incidents SET status = 'acknowledged' WHERE title = 'Acked'`);
  age(f, 25 * 60 * MIN);
  await send(f, "Recent", "warning", "recent");
  const posts = f.posts.length;
  await autoResolveIncidents(f.env);
  assert.deepEqual(open(f).map((r) => r.title), ["Site is DOWN", "Backup missed its check-in", "Recent"]);
  const done = events(f, "resolve");
  assert.equal(done.length, 2);
  assert.match(done[0].text as string, /automatically.*24 hours/);
  assert.equal(JSON.parse(done[0].data as string).automatic, true);
  assert.equal(f.posts.length, posts, "recorded in the timeline, not pushed");
  assert.deepEqual(reminders(f).map((r) => r.title), ["Site is DOWN", "Backup missed its check-in"]);
});

test("auto-resolve can be turned off", async () => {
  const f = fakeEnv({ INCIDENT_AUTO_RESOLVE_HOURS: "0" });
  await send(f, "Old", "critical", "old");
  age(f, 30 * DAY);
  await autoResolveIncidents(f.env);
  assert.equal(open(f).length, 1);
});

// ---------- Failed posts ----------

for (const how of ["throw", "error", "lost"] as const) {
  test(`a first post that fails (${how}) fails the request; the retry posts exactly one message and opens properly`, async () => {
    const f = fakeEnv({ ANTHROPIC_API_KEY: "test-key-not-real" });
    registerTriage();
    Object.assign(f.failing, { count: 1, how });
    await assert.rejects(send(f, "DB down", "critical", "db"), AlertDeliveryError);
    await send(f, "DB down", "critical", "db");
    await send(f, "DB down", "critical", "db");
    assert.equal(f.posts.length, 1);
    const [inc] = open(f);
    assert.equal(inc.message_id, f.posts[0].id);
    assert.equal(inc.alert_count, 3);
    assert.equal(events(f, "alert").length, 1);
    assert.equal(events(f, "repeat").length, 1);
    assert.deepEqual(reminders(f).map((r) => r.incident_id), [inc.id]);
    assert.equal(f.queued.filter((q) => q.body.kind === "triage").length, 1);
  });
}

test("a warning that failed to post is posted as critical if that's what arrives next", async () => {
  const f = fakeEnv();
  f.failing.count = 1;
  await assert.rejects(send(f, "Disk 85%", "warning", "disk"));
  await send(f, "Disk 99%", "critical", "disk");
  assert.deepEqual(f.posts.map((p) => p.alert!.severity), ["critical"]);
  assert.equal(events(f, "alert").length, 1);
  // The other way round: the critical alert nobody saw isn't downgraded by the warning after it.
  f.failing.count = 1;
  await assert.rejects(send(f, "API 5xx", "critical", "api"));
  await send(f, "API slow", "warning", "api");
  assert.equal(f.posts.at(-1)!.alert!.severity, "critical");
});

test("an escalation or a recurrence that fails to post is retried too", async () => {
  const f = fakeEnv();
  await send(f, "Disk 85%", "warning", "disk");
  f.failing.count = 1;
  await assert.rejects(send(f, "Disk 99%", "critical", "disk"));
  await send(f, "Disk 99%", "critical", "disk");
  assert.deepEqual(f.posts.map((p) => p.alert!.severity), ["warning", "critical"]);
  assert.equal(events(f, "escalated").length, 1);
  age(f, 3 * DAY);
  f.failing.count = 1;
  await assert.rejects(send(f, "Disk 99%", "critical", "disk"));
  await send(f, "Disk 99%", "critical", "disk");
  assert.equal(f.posts.length, 3);
  assert.equal(events(f, "recurred").length, 1);
});

test("two alerts racing: one message; if the first one's post fails, the other posts it", async () => {
  const f = fakeEnv();
  await Promise.all([1, 2, 3].map(() => send(f, "DB down", "critical", "db")));
  assert.equal(f.posts.length, 1);
  assert.equal(events(f, "alert").length, 1);
  f.failing.count = 1;
  const results = await Promise.allSettled([1, 2, 3].map(() => send(f, "API down", "critical", "api")));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "fulfilled", "rejected"]);
  assert.equal(f.posts.length, 2);
});

test("a warning and a critical racing: the critical one is never swallowed", async () => {
  const f = fakeEnv();
  await Promise.all([send(f, "Disk", "warning", "disk"), send(f, "Disk", "critical", "disk")]);
  assert.equal(f.posts.at(-1)!.alert!.severity, "critical");
  assert.equal(reminders(f).length, 1);
});

test("an incident left without a message by an older version is posted by its next alert", async () => {
  const f = fakeEnv();
  await send(f, "DB down", "critical", "db");
  f.sql(`UPDATE incidents SET message_id = NULL, notified_at = NULL`);
  await send(f, "DB down", "warning", "db");
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].alert!.severity, "critical");
});

test("an incident whose message was never posted isn't resolved automatically", async () => {
  const f = fakeEnv();
  f.failing.count = 1;
  await assert.rejects(send(f, "DB down", "critical", "db"));
  age(f, 2 * DAY);
  await autoResolveIncidents(f.env);
  assert.equal(open(f).length, 1);
});

test("a failed RESOLVED message fails the request, but its incidents are closed", async () => {
  const f = fakeEnv();
  await send(f, "DB down", "critical", "db");
  f.failing.count = 1;
  await assert.rejects(send(f, "ok", "resolved", "db"));
  assert.equal(open(f).length, 0);
  assert.equal(reminders(f).length, 0);
  await send(f, "ok", "resolved", "db");
  assert.equal(f.posts.at(-1)!.alert!.severity, "resolved");
});

// ---------- Monitors, heartbeats and reminders on the cron ----------

const monitor = (f: Fake, id: string) =>
  f.sql(`INSERT INTO monitors (id, channel_id, name, url, status, fail_count, created_by, created_at) VALUES (?, 'prod', ?, ?, 'up', 1, 'u1', 0)`, id, id, `https://${id}.example/`);
const status = (f: Fake, table: string, id: string) => f.sql(`SELECT status FROM ${table} WHERE id = ?`, id)[0].status;
const check = (ok: boolean) => async () => ({ ok, error: ok ? null : "HTTP 500", latency: 5 });

test("a monitor whose DOWN alert can't be posted tries again on the next run, and doesn't stop the others", async () => {
  const f = fakeEnv();
  monitor(f, "a");
  monitor(f, "b");
  f.failing.count = 1;
  await runMonitors(f.env, check(false));
  assert.deepEqual([status(f, "monitors", "a"), status(f, "monitors", "b")].sort(), ["down", "up"]);
  assert.equal(f.posts.length, 1);
  await runMonitors(f.env, check(false));
  await runMonitors(f.env, check(false));
  assert.deepEqual(f.posts.map((p) => p.alert!.title).sort(), ["a is DOWN", "b is DOWN"]);
  // Recovery is retried the same way.
  f.failing.count = 1;
  await runMonitors(f.env, check(true));
  await runMonitors(f.env, check(true));
  assert.equal(f.posts.filter((p) => p.alert!.severity === "resolved").length, 2);
  assert.equal(open(f).length, 0);
});

test("a check that throws doesn't stop the other monitors", async () => {
  const f = fakeEnv();
  monitor(f, "a");
  monitor(f, "b");
  await runMonitors(f.env, async (url) => {
    if (url.includes("//a.")) throw new Error("boom");
    return { ok: false, error: "HTTP 500", latency: 5 };
  });
  assert.deepEqual(f.posts.map((p) => p.alert!.title), ["b is DOWN"]);
});

test("a heartbeat whose alert can't be posted tries again on the next run, and doesn't stop the others", async () => {
  const f = fakeEnv();
  for (const id of ["a", "b"]) {
    f.sql(`INSERT INTO heartbeats (id, token_hash, channel_id, name, period_sec, grace_sec, status, created_by, created_at) VALUES (?, ?, 'prod', ?, 60, 60, 'new', 'u1', 0)`, id, id, id);
  }
  f.failing.count = 1;
  await checkHeartbeats(f.env);
  assert.deepEqual([status(f, "heartbeats", "a"), status(f, "heartbeats", "b")].sort(), ["late", "new"]);
  await checkHeartbeats(f.env);
  await checkHeartbeats(f.env);
  assert.deepEqual(f.posts.map((p) => p.alert!.title).sort(), ["a missed its check-in", "b missed its check-in"]);
});

test("a reminder that can't be queued is sent on the next run, and doesn't stop the others", async () => {
  const f = fakeEnv();
  await send(f, "A", "critical", "a");
  await send(f, "B", "critical", "b");
  age(f, 6 * MIN);
  const queue = f.env.NOTIFY_QUEUE as unknown as { send: (b: unknown) => Promise<void> };
  const real = queue.send;
  let fail = true;
  queue.send = async (b) => {
    if (fail) throw ((fail = false), new Error("queue is down"));
    return real(b);
  };
  await runReminders(f.env);
  assert.equal(f.queued.length, 1);
  await runReminders(f.env);
  assert.deepEqual(f.queued.map((q) => q.body.message.alert.title).sort(), ["A", "B"]);
});
