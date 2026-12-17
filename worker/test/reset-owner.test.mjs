// Owner recovery: `npm run reset-owner-password` makes a one-time link (through Wrangler, so only
// someone with Cloudflare access can), and the link sets a new password once.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { invitePerson, signupOwner, startWorker } from "./helpers.mjs";

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "..");
let w, owner, wid;

async function script(...extra) {
  const args = ["scripts/reset-owner-password.mjs", "--local", "--config", w.configPath, "--persist-to", w.persistDir, ...extra];
  return run("node", args, { cwd: ROOT, env: { ...process.env, CLOUDFLARE_API_TOKEN: "" } }).catch((e) => e);
}
const linkToken = (stdout) => stdout.match(/#reset=([0-9a-f]{64})/)?.[1];

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  wid = w.sql(`SELECT id FROM workspaces LIMIT 1`)[0].id;
  await invitePerson(w, owner, wid, { name: "Mia" });
});
after(() => w?.stop());

describe("reset-owner-password", () => {
  test("prints a one-time link for the only owner and stores only its hash", async () => {
    const { stdout } = await script("--url", w.base);
    assert.match(stdout, /Reset link for Ops/);
    const token = linkToken(stdout);
    assert.ok(token);
    assert.ok(stdout.includes(`${w.base}/#reset=${token}`));
    const rows = w.sql(`SELECT token_hash, used_at, expires_at FROM password_resets`);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, token);
    assert.ok(rows[0].expires_at - Date.now() <= 3600_000);
  });

  test("the link sets a new password once, signs in, and signs out every other session", async () => {
    const token = linkToken((await script()).stdout);
    const short = await w.api("/api/auth/reset", { json: { token, password: "short" }, raw: true });
    assert.equal(short.status, 400);
    const r = await w.api("/api/auth/reset", { json: { token, password: "a-new-password" } });
    assert.ok(r.token);
    assert.equal(r.user.name, "Ops");
    // The old session is gone; the new password works; the old one doesn't.
    assert.equal((await w.api("/api/channels", { token: owner.token, raw: true })).status, 401);
    const login = await w.api("/api/auth/login", { json: { email: r.user.email, password: "a-new-password" } });
    assert.ok(login.token);
    assert.equal((await w.api("/api/auth/login", { json: { email: r.user.email, password: "password123" }, raw: true })).status, 401);
    // Used once: the same link fails, and older links for the account were cleared.
    const again = await w.api("/api/auth/reset", { json: { token, password: "another-password" }, raw: true });
    assert.equal(again.status, 400);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM password_resets`)[0].n, 0);
  });

  test("expired, made-up and malformed tokens are refused", async () => {
    const token = linkToken((await script()).stdout);
    w.sql(`UPDATE password_resets SET expires_at = ${Date.now() - 1000}`);
    assert.equal((await w.api("/api/auth/reset", { json: { token, password: "whatever-123" }, raw: true })).status, 400);
    assert.equal((await w.api("/api/auth/reset", { json: { token: "a".repeat(64), password: "whatever-123" }, raw: true })).status, 400);
    assert.equal((await w.api("/api/auth/reset", { json: { token: "x' OR 1=1 --", password: "whatever-123" }, raw: true })).status, 400);
  });

  test("with several owners it asks which, and --email picks one", async () => {
    // Invites can't make owners, so promote Kai directly.
    const ops = await w.api("/api/auth/login", { json: { email: w.sql(`SELECT email FROM users WHERE name = 'Ops'`)[0].email, password: "a-new-password" } });
    const second = await invitePerson(w, ops, wid, { name: "Kai", role: "admin" });
    assert.ok(second.token);
    w.sql(`UPDATE workspace_members SET role = 'owner' WHERE user_id = '${second.user.id}'`);
    const ask = await script();
    assert.equal(ask.code, 1);
    assert.match(ask.stderr, /several owners/);
    const kaiEmail = w.sql(`SELECT email FROM users WHERE name = 'Kai'`)[0].email;
    const { stdout } = await script("--email", kaiEmail);
    assert.match(stdout, /Reset link for Kai/);
    const wrong = await script("--email", "nobody@example.com");
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /No owner has the email/);
  });

  test("without --url it uses the address the server has seen, or says to fill it in", async () => {
    const kaiEmail = w.sql(`SELECT email FROM users WHERE name = 'Kai'`)[0].email;
    const { stdout } = await script("--email", kaiEmail);
    assert.match(stdout, /https:\/\/YOUR-TEAMCHAT\/#reset=/);
    w.sql(`INSERT INTO server_keys (name, value, created_at) VALUES ('origin', 'https://chat.example.com', 0)`);
    assert.match((await script("--email", kaiEmail)).stdout, /https:\/\/chat\.example\.com\/#reset=[0-9a-f]{64}/);
  });
});
