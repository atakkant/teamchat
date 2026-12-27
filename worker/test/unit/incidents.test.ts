import assert from "node:assert/strict";
import { test } from "node:test";
import { postAlert } from "../../src/alerts";
import { getIncident, summarize } from "../../src/incidents";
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
