// Workspaces (several teams on one deployment) and roles.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { invitePerson, signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, owner, admin, member;
before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Olga");
  admin = await invitePerson(w, owner, "default", { name: "Adam", role: "admin" });
  member = await invitePerson(w, owner, "default", { name: "Mia" });
});
after(() => w?.stop());

describe("roles: alert settings and integrations need an admin", () => {
  let channelId, monitorId, hookId, beatId;
  before(async () => {
    ({
      channel: { id: channelId },
    } = await w.api("/api/channels", { token: owner.token, json: { name: "alerts", kind: "public" } }));
    await w.api(`/api/channels/${channelId}/join`, { token: member.token, method: "POST" });
    await w.api(`/api/channels/${channelId}/join`, { token: admin.token, method: "POST" });
    monitorId = (await w.api(`/api/channels/${channelId}/monitors`, { token: admin.token, json: { name: "Site", url: "http://127.0.0.1:1/" } })).monitor.id;
    hookId = (await w.api(`/api/channels/${channelId}/webhooks`, { token: admin.token, json: { name: "Prod" } })).webhook.id;
    beatId = (await w.api(`/api/channels/${channelId}/heartbeats`, { token: admin.token, json: { name: "Backup", periodSec: 3600, graceSec: 300 } })).heartbeat.id;
  });

  test("the channel tells the client which role the person has", async () => {
    assert.equal((await w.api(`/api/channels/${channelId}`, { token: member.token })).role, "member");
    assert.equal((await w.api(`/api/channels/${channelId}`, { token: admin.token })).role, "admin");
  });

  test("a member can see the integrations but not change them", async () => {
    for (const kind of ["monitors", "webhooks", "heartbeats"]) {
      assert.equal((await w.api(`/api/channels/${channelId}/${kind}`, { token: member.token, raw: true })).status, 200);
    }
    const attempts = [
      ["POST", `/api/channels/${channelId}/settings`, { notify: "mentions" }],
      ["POST", `/api/channels/${channelId}/test-alert`, undefined],
      ["POST", `/api/channels/${channelId}/monitors`, { url: "https://example.com" }],
      ["POST", `/api/channels/${channelId}/webhooks`, { name: "x" }],
      ["POST", `/api/channels/${channelId}/heartbeats`, { name: "x", periodSec: 3600 }],
      ["DELETE", `/api/monitors/${monitorId}`, undefined],
      ["DELETE", `/api/webhooks/${hookId}`, undefined],
      ["DELETE", `/api/heartbeats/${beatId}`, undefined],
    ];
    for (const [method, path, json] of attempts) {
      const r = await w.api(path, { token: member.token, method, json, raw: true });
      assert.equal(r.status, 403, `${method} ${path} should be refused for a member`);
    }
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM monitors WHERE id = '${monitorId}'`)[0].n, 1, "monitor still there");
  });

  test("any member can still acknowledge an alert", async () => {
    const hook = await w.api(`/api/channels/${channelId}/webhooks`, { token: admin.token, json: { name: "Ack test" } });
    await fetch(hook.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Disk full", severity: "critical" }) });
    const { messages } = await w.api(`/api/channels/${channelId}/messages`, { token: member.token });
    const alert = messages.find((m) => m.alert?.title === "Disk full");
    const r = await w.api(`/api/channels/${channelId}/messages/${alert.id}/ack`, { token: member.token, method: "POST" });
    assert.equal(r.ack.by, "Mia");
  });

  test("an admin can change settings and delete integrations", async () => {
    await w.api(`/api/channels/${channelId}/settings`, { token: admin.token, json: { notify: "all" } });
    await w.api(`/api/monitors/${monitorId}`, { token: admin.token, method: "DELETE" });
    await w.api(`/api/webhooks/${hookId}`, { token: admin.token, method: "DELETE" });
    await w.api(`/api/heartbeats/${beatId}`, { token: admin.token, method: "DELETE" });
  });
});

describe("roles: managing people", () => {
  test("members can't change roles or remove people", async () => {
    const r1 = await w.api(`/api/workspaces/default/members/${admin.user.id}`, { token: member.token, json: { role: "member" }, raw: true });
    assert.equal(r1.status, 403);
    const r2 = await w.api(`/api/workspaces/default/members/${admin.user.id}`, { token: member.token, method: "DELETE", raw: true });
    assert.equal(r2.status, 403);
  });

  test("admins can't create admins or touch owners; owners can", async () => {
    const extra = await invitePerson(w, owner, "default", { name: "Ned" });
    const r = await w.api(`/api/workspaces/default/members/${extra.user.id}`, { token: admin.token, json: { role: "admin" }, raw: true });
    assert.equal(r.status, 403);
    const r2 = await w.api(`/api/workspaces/default/members/${owner.user.id}`, { token: admin.token, method: "DELETE", raw: true });
    assert.equal(r2.status, 403);
    await w.api(`/api/workspaces/default/members/${extra.user.id}`, { token: owner.token, json: { role: "admin" } });
    const { members } = await w.api("/api/workspaces/default/members", { token: owner.token });
    assert.equal(members.find((m) => m.id === extra.user.id).role, "admin");
    assert.ok(members.every((m) => "email" in m), "admins see emails");
    const asMember = await w.api("/api/workspaces/default/members", { token: member.token });
    assert.ok(asMember.members.every((m) => !("email" in m)), "members don't see emails");
  });

  test("the last owner can't be demoted or leave", async () => {
    const r = await w.api(`/api/workspaces/default/members/${owner.user.id}`, { token: owner.token, json: { role: "admin" }, raw: true });
    assert.equal(r.status, 400);
    const r2 = await w.api(`/api/workspaces/default/members/${owner.user.id}`, { token: owner.token, method: "DELETE", raw: true });
    assert.equal(r2.status, 400);
  });

  test("an admin can remove a member: access ends at once, and their open socket is closed", async () => {
    const victim = await invitePerson(w, owner, "default", { name: "Vic" });
    const sock = await w.connect(victim.token, "general");
    await sock.waitFor((f) => f.type === "history");
    await w.api(`/api/workspaces/default/members/${victim.user.id}`, { token: admin.token, method: "DELETE" });
    // The server sends a close frame (code 4003); the client is CLOSING (2) or CLOSED (3) from then on.
    for (let i = 0; i < 50 && sock.ws.readyState < 2; i++) await sleep(100);
    assert.ok(sock.ws.readyState >= 2, "the socket was closed by the server");
    assert.equal((await w.api("/api/channels/general/messages", { token: victim.token, raw: true })).status, 401, "no workspace left, so the session was revoked");
  });
});

describe("workspaces are separate teams", () => {
  let teamB, bob, bobChannel;
  before(async () => {
    // A second team on the same deployment: Bob is invited to it and nothing else.
    const created = await w.api("/api/workspaces", { token: owner.token, json: { name: "Team B" } });
    teamB = created.workspace.id;
    assert.equal(created.workspace.role, "owner");
    bob = await invitePerson(w, owner, teamB, { name: "Bob" });
    bobChannel = (await w.api("/api/channels", { token: bob.token, json: { name: "b-only", workspaceId: teamB } })).channel.id;
  });

  test("each workspace has its own #general and channel list", async () => {
    const a = await w.api("/api/channels?workspace=default", { token: owner.token });
    const b = await w.api(`/api/channels?workspace=${teamB}`, { token: owner.token });
    assert.ok(a.channels.some((c) => c.id === "general"));
    assert.ok(b.channels.some((c) => c.name === "general" && c.id !== "general"));
    assert.ok(!a.channels.concat(a.browse).some((c) => c.id === bobChannel));
    assert.ok(b.browse.some((c) => c.id === bobChannel));
  });

  test("someone in one workspace can't see the other workspace's people or channels", async () => {
    const { users } = await w.api("/api/users", { token: bob.token });
    assert.deepEqual(users.map((u) => u.name).sort(), ["Bob", "Olga"]);
    assert.equal((await w.api("/api/users?workspace=default", { token: bob.token, raw: true })).status, 403);
    assert.equal((await w.api("/api/channels?workspace=default", { token: bob.token, raw: true })).status, 403);
    assert.equal((await w.api("/api/channels/general/join", { token: bob.token, method: "POST", raw: true })).status, 403);
    assert.equal((await w.api("/api/channels/general/messages", { token: bob.token, raw: true })).status, 403);
    assert.equal((await w.api("/api/channels/general/ws-ticket", { token: bob.token, method: "POST", raw: true })).status, 403);
  });

  test("no DMs or channel invites across workspaces", async () => {
    const dm = await w.api("/api/dms", { token: bob.token, json: { userId: member.user.id }, raw: true });
    assert.equal(dm.status, 400);
    const add = await w.api(`/api/channels/${bobChannel}/members`, { token: bob.token, json: { userId: member.user.id }, raw: true });
    assert.equal(add.status, 400);
    const ok = await w.api("/api/dms", { token: bob.token, json: { userId: owner.user.id, workspaceId: teamB } });
    assert.equal(ok.channel.workspaceId, teamB);
  });

  test("an existing user joins another workspace by accepting an invite", async () => {
    const { code } = await w.api(`/api/workspaces/${teamB}/invites`, { token: owner.token, json: {} });
    const r = await w.api("/api/invites/accept", { token: member.token, json: { invite: code } });
    assert.equal(r.workspace.id, teamB);
    const me = await w.api("/api/me", { token: member.token });
    assert.deepEqual(me.workspaces.map((x) => x.id).sort(), ["default", teamB].sort());
    // Being a member in one workspace says nothing about the other.
    assert.equal(me.workspaces.find((x) => x.id === teamB).role, "member");
  });

  test("being an admin in one workspace doesn't make you an admin in another", async () => {
    const r = await w.api(`/api/workspaces/${teamB}/invites`, { token: admin.token, json: {}, raw: true });
    assert.equal(r.status, 403);
  });
});

describe("profiles", () => {
  test("a profile shows the email to admins, to yourself, and to people you have a DM with", async () => {
    const pat = await invitePerson(w, owner, "default", { name: "Pat" });
    const quinn = await invitePerson(w, owner, "default", { name: "Quinn" });
    const profile = (token, id) => w.api(`/api/workspaces/default/members/${id}`, { token }).then((r) => r.profile);

    const asStranger = await profile(quinn.token, pat.user.id);
    assert.equal(asStranger.name, "Pat");
    assert.equal(asStranger.role, "member");
    assert.ok(!("email" in asStranger), "no shared DM, so no email");
    assert.ok((await profile(admin.token, pat.user.id)).email, "admins see it");
    assert.ok((await profile(pat.token, pat.user.id)).email, "you see your own");

    await w.api("/api/dms", { token: quinn.token, json: { userId: pat.user.id, workspaceId: "default" } });
    assert.ok((await profile(quinn.token, pat.user.id)).email, "Quinn has a DM with Pat");
    assert.ok((await profile(pat.token, quinn.user.id)).email, "and the other way round");

    const r = await w.api(`/api/workspaces/default/members/nobody`, { token: quinn.token, raw: true });
    assert.equal(r.status, 404);
  });
});
