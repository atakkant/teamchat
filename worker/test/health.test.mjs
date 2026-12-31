// GET /api/health (is the every-minute job running?), and the server's own name.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { signupOwner, startWorker } from "./helpers.mjs";

let w;
before(async () => (w = await startWorker({ APP_NAME: "Night shift" })));
after(() => w?.stop());
const check = () => w.api("/api/health", { raw: true });
const lastRun = (ms) => w.sql(`UPDATE server_keys SET value = '${Date.now() - ms}' WHERE name = 'cron_ok'`);

describe("health address", () => {
  test("it isn't healthy before the every-minute job has run", async () => {
    const r = await check();
    assert.equal(r.status, 503);
    assert.deepEqual(r.data, { ok: false, lastGoodRun: null, secondsAgo: null, channelStorage: null });
  });

  test("it's healthy after a run, without signing in", async () => {
    await w.tick();
    const r = await check();
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.ok(r.data.secondsAgo < 30);
    assert.equal((await fetch(`${w.base}/api/health`, { method: "HEAD" })).status, 200);
  });

  test("it reports trouble once no run has gone well for five minutes", async () => {
    lastRun(4 * 60_000);
    assert.equal((await check()).status, 200);
    lastRun(6 * 60_000);
    assert.equal((await check()).status, 503);
  });

  test("a run in which one job fails doesn't count", async () => {
    w.sql(`ALTER TABLE heartbeats RENAME TO heartbeats_broken`);
    await w.tick();
    assert.equal((await check()).status, 503);
    w.sql(`ALTER TABLE heartbeats_broken RENAME TO heartbeats`);
    await w.tick();
    assert.equal((await check()).status, 200);
  });

  test("it says where channels are stored once one has been used", async () => {
    const owner = await signupOwner(w);
    await w.connect(owner.token, "general").then((c) => c.ws.close());
    assert.equal((await check()).data.channelStorage, "default");
  });
});

test("APP_NAME is the name of the installed web app", async () => {
  const res = await fetch(`${w.base}/manifest.webmanifest`);
  assert.match(res.headers.get("Content-Type"), /manifest\+json|application\/json/);
  const m = await res.json();
  assert.equal(m.name, "Night shift");
  assert.equal(m.short_name, "Night shift");
  assert.equal(m.icons.length, 2);
});
