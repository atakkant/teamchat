// First-run checklist and deploy setup: what the checklist reports as set up, who can see it, and
// that the Deploy to Cloudflare configuration runs migrations and asks for the right secrets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { invitePerson, signupOwner, startWorker } from "./helpers.mjs";

const ROOT = join(import.meta.dirname, "..");
let w, owner, mia, wid;

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  wid = w.sql(`SELECT id FROM workspaces LIMIT 1`)[0].id;
  mia = await invitePerson(w, owner, wid, { name: "Mia" });
});
after(() => w?.stop());

describe("first-run checklist", () => {
  test("starts empty, and only admins can read it", async () => {
    const o = await w.api(`/api/workspaces/${wid}/onboarding`, { token: owner.token });
    assert.equal(o.alertChannel, null);
    assert.deepEqual(o.sources, { monitors: 0, heartbeats: 0, webhooks: 0 });
    assert.deepEqual(o.phone, { webPush: 0, routes: 0, appDevices: 0 });
    assert.equal(o.ai.triage, null);
    assert.equal(o.tokens, 0);
    const res = await w.api(`/api/workspaces/${wid}/onboarding`, { token: mia.token, raw: true });
    assert.equal(res.status, 403);
  });

  test("reflects the alert channel, sources, phone routes and tokens as they're added", async () => {
    const ch = (await w.api("/api/channels", { token: owner.token, json: { name: "alerts", kind: "private", workspaceId: wid } })).channel;
    await w.api(`/api/channels/${ch.id}/settings`, { token: owner.token, json: { notify: "all" } });
    await w.api(`/api/channels/${ch.id}/webhooks`, { token: owner.token, json: { name: "App" } });
    await w.api("/api/routes", { token: owner.token, json: { kind: "ntfy", topic: "teamchat-onboarding-test" } });
    await w.api(`/api/workspaces/${wid}/tokens`, { token: owner.token, json: { name: "Claude Code", scopes: ["incidents:read"], channelIds: [ch.id] } });
    const o = await w.api(`/api/workspaces/${wid}/onboarding`, { token: owner.token });
    assert.deepEqual(o.alertChannel, { id: ch.id, name: "alerts" });
    assert.equal(o.sources.webhooks, 1);
    assert.equal(o.phone.routes, 1);
    assert.equal(o.tokens, 1);
  });

  test("the test alert counts browsers and alert routes as well as app devices", async () => {
    const { alertChannel } = await w.api(`/api/workspaces/${wid}/onboarding`, { token: owner.token });
    // The ntfy route points at ntfy.sh, which tests never reach; delivery runs in the queue and
    // failures are recorded on the route, so only the count is checked here.
    w.sql(`UPDATE alert_routes SET config = 'v1.x.y'`); // unreadable: the queue job records an error instead of sending
    const r = await w.api(`/api/channels/${alertChannel.id}/test-alert`, { token: owner.token, method: "POST" });
    assert.equal(r.devices, 1);
  });
});

describe("deploy configuration", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

  test("npm run deploy applies migrations (by binding name) before deploying", () => {
    assert.match(pkg.scripts.deploy, /^wrangler d1 migrations apply DB --remote && wrangler deploy$/);
  });

  test("the setup page asks for the secrets the Worker reads, with descriptions", () => {
    const example = readFileSync(join(ROOT, ".dev.vars.example"), "utf8");
    const names = [...example.matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);
    assert.deepEqual(names, ["JWT_SECRET", "SETUP_TOKEN", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]);
    for (const n of names) assert.ok(pkg.cloudflare.bindings[n]?.description, `${n} has a description`);
    const types = readFileSync(join(ROOT, "src", "types.ts"), "utf8");
    for (const n of names) assert.match(types, new RegExp(`\\b${n}\\??:`), `${n} is in Env`);
  });

  test("wrangler.jsonc carries no account-specific resource ids", () => {
    const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
    assert.ok(!/"(database_id|id|account_id)"\s*:/.test(config));
  });

  test("the README's Deploy to Cloudflare button points at the worker directory", () => {
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    assert.match(readme, /https:\/\/deploy\.workers\.cloudflare\.com\/\?url=https:\/\/github\.com\/atakkant\/teamchat\/tree\/main\/worker/);
  });
});
