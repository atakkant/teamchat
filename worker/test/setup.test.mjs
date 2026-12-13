// Server settings for self-hosters: SETUP_TOKEN (who may create the first account) and
// ALLOW_WORKSPACE_CREATION=false.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { email, startWorker } from "./helpers.mjs";

const SETUP_TOKEN = "setup_0123456789abcdefghijklmnop";
let w;
before(async () => (w = await startWorker({ SETUP_TOKEN, ALLOW_WORKSPACE_CREATION: "false" })));
after(() => w?.stop());

const signup = (invite) =>
  w.api("/api/auth/signup", {
    json: { email: email("first"), name: "First", password: "password123", ...(invite ? { invite } : {}) },
    raw: true,
  });

describe("SETUP_TOKEN", () => {
  let owner;

  test("an unclaimed server doesn't say so", async () => {
    assert.deepEqual(await w.api("/api/auth/config"), { signup: "invite" });
  });

  test("the first account needs the setup code", async () => {
    assert.equal((await signup()).status, 403);
    assert.equal((await signup("wrong_0123456789abcdefghijklmn")).status, 403);
    assert.equal(w.sql("SELECT COUNT(*) AS n FROM users")[0].n, 0);
  });

  test("the setup link shows as an owner invite until it's used", async () => {
    const { invite } = await w.api("/api/invites/lookup", { json: { code: SETUP_TOKEN } });
    assert.equal(invite.role, "owner");
  });

  test("with the setup code, the first account becomes the owner", async () => {
    const r = await signup(SETUP_TOKEN);
    assert.equal(r.status, 200);
    owner = r.data;
    const me = await w.api("/api/me", { token: owner.token });
    assert.deepEqual(me.workspaces, [{ id: "default", name: "TeamChat", role: "owner" }]);
  });

  test("after that, the setup code is useless", async () => {
    assert.equal((await signup(SETUP_TOKEN)).status, 403);
    assert.equal((await w.api("/api/invites/lookup", { json: { code: SETUP_TOKEN }, raw: true })).status, 404);
  });

  test("ALLOW_WORKSPACE_CREATION=false stops anyone creating workspaces", async () => {
    const { canCreateWorkspaces } = await w.api("/api/workspaces", { token: owner.token });
    assert.equal(canCreateWorkspaces, false);
    const r = await w.api("/api/workspaces", { token: owner.token, json: { name: "Side project" }, raw: true });
    assert.equal(r.status, 403);
  });
});
