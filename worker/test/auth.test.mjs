// Sign-up, invites, sessions and the WebSocket ticket.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { email, invitePerson, roomInWindow, signupOwner, startWorker } from "./helpers.mjs";

let w;
before(async () => (w = await startWorker()));
after(() => w?.stop());

describe("sign-up is invite-only", () => {
  let owner;

  test("the very first account becomes the owner of the default workspace", async () => {
    assert.deepEqual(await w.api("/api/auth/config"), { signup: "first-user" });
    owner = await signupOwner(w);
    assert.match(owner.token, /^tc_/);
    const me = await w.api("/api/me", { token: owner.token });
    assert.deepEqual(me.workspaces, [{ id: "default", name: "TeamChat", role: "owner" }]);
    assert.deepEqual(await w.api("/api/auth/config"), { signup: "invite" });
  });

  test("after that, signing up without an invite is refused", async () => {
    const r = await w.api("/api/auth/signup", {
      json: { email: email(), name: "Stranger", password: "password123" },
      raw: true,
    });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /invite-only/);
  });

  test("a made-up invite code is refused", async () => {
    const r = await w.api("/api/auth/signup", {
      json: { email: email(), name: "Stranger", password: "password123", invite: "x".repeat(32) },
      raw: true,
    });
    assert.equal(r.status, 403);
  });

  test("an invite link works once by default, then it's used up", async () => {
    const { code, url } = await w.api("/api/workspaces/default/invites", { token: owner.token, json: {} });
    assert.ok(url.endsWith(`/#invite=${code}`), "the code is in the #fragment, which is never sent to servers");
    const info = await w.api("/api/invites/lookup", { json: { code: code } });
    assert.equal(info.invite.workspace, "TeamChat");
    assert.equal(info.invite.role, "member");

    const a = await w.api("/api/auth/signup", { json: { email: email(), name: "Ana", password: "password123", invite: code } });
    const me = await w.api("/api/me", { token: a.token });
    assert.deepEqual(me.workspaces, [{ id: "default", name: "TeamChat", role: "member" }]);
    const { channels } = await w.api("/api/channels", { token: a.token });
    assert.ok(channels.some((c) => c.id === "general"), "new members join #general");

    const again = await w.api("/api/auth/signup", {
      json: { email: email(), name: "Bo", password: "password123", invite: code },
      raw: true,
    });
    assert.equal(again.status, 403);
    assert.equal((await w.api("/api/invites/lookup", { json: { code: code }, raw: true })).status, 404);
  });

  test("a multi-use invite counts its uses; a duplicate email doesn't use one up", async () => {
    const { code } = await w.api("/api/workspaces/default/invites", { token: owner.token, json: { maxUses: 2 } });
    const mail = email();
    await w.api("/api/auth/signup", { json: { email: mail, name: "Cy", password: "password123", invite: code } });
    const dup = await w.api("/api/auth/signup", { json: { email: mail, name: "Cy", password: "password123", invite: code }, raw: true });
    assert.equal(dup.status, 409);
    await w.api("/api/auth/signup", { json: { email: email(), name: "Di", password: "password123", invite: code } });
    const third = await w.api("/api/auth/signup", { json: { email: email(), name: "Ed", password: "password123", invite: code }, raw: true });
    assert.equal(third.status, 403);
  });

  test("revoked and expired invites don't work", async () => {
    const created = await w.api("/api/workspaces/default/invites", { token: owner.token, json: { maxUses: 5 } });
    const { invites } = await w.api("/api/workspaces/default/invites", { token: owner.token });
    assert.ok(invites.some((i) => i.id === created.invite.id));
    await w.api(`/api/invites/${created.invite.id}`, { token: owner.token, method: "DELETE" });
    const r = await w.api("/api/auth/signup", {
      json: { email: email(), name: "Fay", password: "password123", invite: created.code },
      raw: true,
    });
    assert.equal(r.status, 403);

    const old = await w.api("/api/workspaces/default/invites", { token: owner.token, json: {} });
    w.sql(`UPDATE invites SET expires_at = 1 WHERE id = '${old.invite.id}'`);
    const r2 = await w.api("/api/auth/signup", {
      json: { email: email(), name: "Gus", password: "password123", invite: old.code },
      raw: true,
    });
    assert.equal(r2.status, 403);
  });

  test("members can't create invites; only owners can invite admins", async () => {
    const member = await invitePerson(w, owner, "default", { name: "Hal" });
    const r = await w.api("/api/workspaces/default/invites", { token: member.token, json: {}, raw: true });
    assert.equal(r.status, 403);
    const admin = await invitePerson(w, owner, "default", { name: "Ivy", role: "admin" });
    assert.equal((await w.api("/api/me", { token: admin.token })).workspaces[0].role, "admin");
    const r2 = await w.api("/api/workspaces/default/invites", { token: admin.token, json: { role: "admin" }, raw: true });
    assert.equal(r2.status, 403);
    await w.api("/api/workspaces/default/invites", { token: admin.token, json: { role: "member" } });
  });
});

describe("sessions", () => {
  let owner;
  before(async () => {
    owner = await w.api("/api/auth/login", {
      json: { email: w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email, password: "password123" },
    });
  });

  test("the session token is only accepted in the Authorization header, not in the URL", async () => {
    assert.equal((await w.api("/api/me", { token: owner.token, raw: true })).status, 200);
    const r = await fetch(`${w.base}/api/me?token=${encodeURIComponent(owner.token)}`);
    assert.equal(r.status, 401);
  });

  test("old-style JWTs and made-up tokens are rejected", async () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
    assert.equal((await w.api("/api/me", { token: jwt, raw: true })).status, 401);
    assert.equal((await w.api("/api/me", { token: "tc_nope", raw: true })).status, 401);
  });

  test("only a hash of the token is stored", async () => {
    const rows = w.sql("SELECT token_hash FROM sessions");
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash) && r.token_hash !== owner.token));
  });

  test("signing out revokes the token on the server", async () => {
    const extra = await w.api("/api/auth/login", {
      json: { email: w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email, password: "password123" },
    });
    await w.api("/api/auth/logout", { token: extra.token, method: "POST" });
    assert.equal((await w.api("/api/me", { token: extra.token, raw: true })).status, 401);
    assert.equal((await w.api("/api/me", { token: owner.token, raw: true })).status, 200, "other sessions keep working");
  });

  test("sessions are listed, and one can be signed out remotely", async () => {
    const phone = await w.api("/api/auth/login", {
      json: { email: w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email, password: "password123" },
      headers: { "User-Agent": "okhttp/4.12.0" },
    });
    const { sessions } = await w.api("/api/auth/sessions", { token: owner.token });
    const current = sessions.find((s) => s.current);
    const phoneRow = sessions.find((s) => s.device === "Android app");
    assert.ok(current && phoneRow);
    await w.api(`/api/auth/sessions/${phoneRow.id}`, { token: owner.token, method: "DELETE" });
    assert.equal((await w.api("/api/me", { token: phone.token, raw: true })).status, 401);
  });

  test("'sign out everywhere else' keeps only the current session", async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    const a = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    const b = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    const { revoked } = await w.api("/api/auth/sessions/revoke-others", { token: a.token, method: "POST" });
    assert.ok(revoked >= 2);
    assert.equal((await w.api("/api/me", { token: b.token, raw: true })).status, 401);
    assert.equal((await w.api("/api/me", { token: owner.token, raw: true })).status, 401);
    assert.equal((await w.api("/api/me", { token: a.token, raw: true })).status, 200);
    owner = a;
  });

  test("an idle session expires", async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    const s = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    w.sql(`UPDATE sessions SET expires_at = ${Date.now() - 1000} WHERE revoked_at IS NULL AND last_used = (SELECT MAX(last_used) FROM sessions)`);
    assert.equal((await w.api("/api/me", { token: s.token, raw: true })).status, 401);
  });

  test("repeated wrong passwords are rate-limited", async () => {
    await roomInWindow(15 * 60_000);
    const mail = email("victim");
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await w.api("/api/auth/login", { json: { email: mail, password: "wrong-password" }, raw: true })).status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.equal(statuses[10], 429);
  });
});

describe("WebSocket tickets", () => {
  let owner;
  before(async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    owner = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
  });

  test("a ticket opens the channel socket and history arrives", async () => {
    const c = await w.connect(owner.token, "general");
    const h = await c.waitFor((f) => f.type === "history");
    assert.ok(Array.isArray(h.messages));
    c.ws.close();
  });

  test("the session token itself can't be used in the WebSocket URL", async () => {
    assert.equal(await w.wsHandshake(`/api/channels/general/ws?token=${encodeURIComponent(owner.token)}`), 401);
  });

  test("a ticket only works for the channel it was made for, and can't be tampered with", async () => {
    const { channel } = await w.api("/api/channels", { token: owner.token, json: { name: "other" } });
    const { ticket } = await w.api(`/api/channels/${channel.id}/ws-ticket`, { token: owner.token, method: "POST" });
    assert.equal(await w.wsHandshake(`/api/channels/${channel.id}/ws?ticket=${encodeURIComponent(ticket)}`), 101);
    assert.equal(await w.wsHandshake(`/api/channels/general/ws?ticket=${encodeURIComponent(ticket)}`), 401);
    const tampered = ticket.slice(0, -2) + (ticket.endsWith("AA") ? "BB" : "AA");
    assert.equal(await w.wsHandshake(`/api/channels/${channel.id}/ws?ticket=${encodeURIComponent(tampered)}`), 401);
  });

  test("a ticket stops working once its session is signed out", async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    const s = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    const { ticket } = await w.api("/api/channels/general/ws-ticket", { token: s.token, method: "POST" });
    await w.api("/api/auth/logout", { token: s.token, method: "POST" });
    assert.equal(await w.wsHandshake(`/api/channels/general/ws?ticket=${encodeURIComponent(ticket)}`), 401);
  });
});

describe("files", () => {
  test("files need the session header or a short-lived signed link", async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    const owner = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    const form = new FormData();
    form.append("file", new Blob(["hello file"], { type: "text/plain" }), "note.txt");
    const up = await fetch(`${w.base}/api/channels/general/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.token}` },
      body: form,
    });
    const { attachment } = await up.json();
    const path = `/api/files/${attachment.key.split("/").map(encodeURIComponent).join("/")}`;

    assert.equal((await fetch(w.base + path)).status, 401);
    const withHeader = await fetch(w.base + path, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(await withHeader.text(), "hello file");

    const { url } = await w.api("/api/files/link", { token: owner.token, json: { key: attachment.key } });
    assert.ok(!url.includes(owner.token));
    assert.equal(await (await fetch(url)).text(), "hello file");
    const other = url.replace(encodeURIComponent("note.txt"), "other.txt");
    assert.equal((await fetch(other)).status, 403, "a link only opens the file it was made for");
  });

  test("only images and plain text open in the browser; other files download, and all are sandboxed", async () => {
    const mail = w.sql("SELECT email FROM users ORDER BY created_at LIMIT 1")[0].email;
    const owner = await w.api("/api/auth/login", { json: { email: mail, password: "password123" } });
    const fetchUploaded = async (content, type, name) => {
      const form = new FormData();
      form.append("file", new Blob([content], { type }), name);
      const up = await fetch(`${w.base}/api/channels/general/files`, {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.token}` },
        body: form,
      });
      const { attachment } = await up.json();
      const path = `/api/files/${attachment.key.split("/").map(encodeURIComponent).join("/")}`;
      return fetch(w.base + path, { headers: { Authorization: `Bearer ${owner.token}` } });
    };

    for (const [content, type, name] of [
      ["<script>alert(localStorage.token)</script>", "text/html", "evil.html"],
      ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml", "evil.svg"],
      ["<x:script xmlns:x='http://www.w3.org/1999/xhtml'>alert(1)</x:script>", "application/xhtml+xml", "evil.xhtml"],
    ]) {
      const r = await fetchUploaded(content, type, name);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "application/octet-stream", name);
      assert.match(r.headers.get("content-disposition"), /^attachment;/, name);
      assert.match(r.headers.get("content-security-policy"), /^sandbox;/, name);
    }

    const png = await fetchUploaded(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png", "shot.png");
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.match(png.headers.get("content-disposition"), /^inline;/);
    assert.match(png.headers.get("content-security-policy"), /^sandbox;/);

    const txt = await fetchUploaded("plain", "text/plain", "log.txt");
    assert.equal(txt.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.match(txt.headers.get("content-disposition"), /^inline;/);
  });
});

describe("web client", () => {
  test("pages are sent with a strict Content-Security-Policy and can't be framed", async () => {
    const r = await fetch(`${w.base}/`);
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  });
});
