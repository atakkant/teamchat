// API tokens: what a token can and can't reach.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { invitePerson, roomInWindow, signupOwner, startWorker } from "./helpers.mjs";

let w, owner, mia, alerts, quiet;
before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Olga");
  mia = await invitePerson(w, owner, "default", { name: "Mia" });
  ({ channel: alerts } = await w.api("/api/channels", { token: owner.token, json: { name: "alerts", kind: "public" } }));
  await w.api(`/api/channels/${alerts.id}/settings`, { token: owner.token, json: { notify: "all" } });
  ({ channel: quiet } = await w.api("/api/channels", { token: owner.token, json: { name: "quiet", kind: "private" } }));
  await w.api(`/api/channels/${alerts.id}/monitors`, { token: owner.token, json: { name: "Shop", url: "http://example.invalid/" } });
  await w.api(`/api/channels/${quiet.id}/monitors`, { token: owner.token, json: { name: "Secret", url: "http://example.invalid/x" } });
});
after(() => w?.stop());

const create = (json, token = owner.token) => w.api("/api/workspaces/default/tokens", { token, json, raw: true });
const call = (path, secret) => w.api(path, { token: secret, raw: true });

describe("creating tokens", () => {
  test("an admin creates a token; it's shown once and only its hash is stored", async () => {
    const r = await create({ name: "Claude Code", scopes: ["incidents:read", "monitors:read"] });
    assert.equal(r.status, 201);
    assert.match(r.data.secret, /^tca_[A-Za-z0-9_-]{60,}$/);
    assert.deepEqual(r.data.token.channelIds, [alerts.id], "defaults to the admin's alert channels");
    assert.equal(r.data.token.expiresAt, null, "no expiry by default");
    const [row] = w.sql(`SELECT token_hash, created_by FROM api_tokens WHERE id = '${r.data.token.id}'`);
    assert.notEqual(row.token_hash, r.data.secret);
    assert.equal(row.created_by, owner.user.id);
    const list = await w.api("/api/workspaces/default/tokens", { token: owner.token });
    assert.equal(list.tokens.length, 1);
    assert.ok(!JSON.stringify(list).includes(r.data.secret), "the list never contains the secret");
  });

  test("members can't create or list tokens; bad input is refused", async () => {
    assert.equal((await create({ name: "x", scopes: ["monitors:read"] }, mia.token)).status, 403);
    assert.equal((await w.api("/api/workspaces/default/tokens", { token: mia.token, raw: true })).status, 403);
    assert.equal((await create({ name: "x", scopes: ["admin"] })).status, 400, "unknown scope");
    assert.equal((await create({ name: "x", scopes: [] })).status, 400, "no scope");
    assert.equal((await create({ name: "", scopes: ["monitors:read"] })).status, 400, "no name");
    assert.equal((await create({ name: "x", scopes: ["monitors:read"], expiresInDays: 0 })).status, 400);
  });

  test("a token can only be given channels the admin is in, never DMs", async () => {
    const { channel: dm } = await w.api("/api/dms", { token: owner.token, json: { userId: mia.user.id } });
    assert.equal((await create({ name: "x", scopes: ["monitors:read"], channelIds: [dm.id] })).status, 403);
    const { channel: miasOwn } = await w.api("/api/channels", { token: mia.token, json: { name: "mias", kind: "private" } });
    assert.equal((await create({ name: "x", scopes: ["monitors:read"], channelIds: [miasOwn.id] })).status, 403);
  });
});

describe("using tokens", () => {
  test("a token reads its own channels' monitors and nothing else", async () => {
    const { data } = await create({ name: "Reader", scopes: ["monitors:read"] });
    const me = await call("/api/v1/token", data.secret);
    assert.equal(me.status, 200);
    assert.deepEqual(me.data.channels, [{ id: alerts.id, name: "alerts" }]);
    const mons = await call("/api/v1/monitors", data.secret);
    assert.equal(mons.status, 200);
    assert.deepEqual(mons.data.monitors.map((m) => m.name), ["Shop"], "the private channel's monitor isn't visible");
    // Chosen channels work too.
    const both = await create({ name: "Both", scopes: ["monitors:read"], channelIds: [alerts.id, quiet.id] });
    assert.deepEqual((await call("/api/v1/monitors", both.data.secret)).data.monitors.map((m) => m.name).sort(), ["Secret", "Shop"]);
  });

  test("a token can't call any session endpoint, and a session can't call token endpoints", async () => {
    const { data } = await create({ name: "Narrow", scopes: ["monitors:read"] });
    for (const path of ["/api/me", "/api/channels", "/api/workspaces", `/api/channels/${alerts.id}/messages`, "/api/workspaces/default/tokens"]) {
      assert.equal((await call(path, data.secret)).status, 401, path);
    }
    assert.equal((await w.api(`/api/channels/${alerts.id}/ws-ticket`, { token: data.secret, method: "POST", raw: true })).status, 401);
    assert.equal((await call("/api/v1/monitors", owner.token)).status, 401, "a session token is not an API token");
    assert.equal((await call("/api/v1/monitors", undefined)).status, 401);
  });

  test("out-of-scope calls get 403", async () => {
    const { data } = await create({ name: "Incidents only", scopes: ["incidents:read"] });
    const r = await call("/api/v1/monitors", data.secret);
    assert.equal(r.status, 403);
    assert.match(r.data.error, /monitors:read/);
  });

  test("revoking takes effect on the next call", async () => {
    const { data } = await create({ name: "Short lived", scopes: ["monitors:read"] });
    assert.equal((await call("/api/v1/monitors", data.secret)).status, 200);
    assert.equal((await w.api(`/api/tokens/${data.token.id}`, { token: mia.token, method: "DELETE", raw: true })).status, 403, "members can't revoke");
    await w.api(`/api/tokens/${data.token.id}`, { token: owner.token, method: "DELETE" });
    assert.equal((await call("/api/v1/monitors", data.secret)).status, 401);
  });

  test("expired tokens and tokens whose creator lost admin stop working", async () => {
    const { data } = await create({ name: "Expiring", scopes: ["monitors:read"], expiresInDays: 1 });
    w.sql(`UPDATE api_tokens SET expires_at = 1 WHERE id = '${data.token.id}'`);
    assert.equal((await call("/api/v1/monitors", data.secret)).status, 401);

    const ada = await invitePerson(w, owner, "default", { name: "Ada" });
    await w.api(`/api/workspaces/default/members/${ada.user.id}`, { token: owner.token, json: { role: "admin" } });
    await w.api(`/api/channels/${alerts.id}/join`, { token: ada.token, method: "POST" });
    const ad = await create({ name: "Adas", scopes: ["monitors:read"] }, ada.token);
    assert.equal(ad.status, 201);
    assert.equal((await call("/api/v1/monitors", ad.data.secret)).status, 200);
    await w.api(`/api/workspaces/default/members/${ada.user.id}`, { token: owner.token, json: { role: "member" } });
    assert.equal((await call("/api/v1/monitors", ad.data.secret)).status, 401);
  });

  test("tokens are rate-limited and record when they were last used", async () => {
    await roomInWindow(60_000);
    const { data } = await create({ name: "Busy", scopes: ["monitors:read"] });
    const statuses = [];
    for (let i = 0; i < 62; i++) statuses.push((await call("/api/v1/token", data.secret)).status);
    assert.equal(statuses.filter((s) => s === 200).length, 60);
    assert.equal(statuses.at(-1), 429);
    assert.ok(w.sql(`SELECT last_used FROM api_tokens WHERE id = '${data.token.id}'`)[0].last_used > 0);
  });
});
