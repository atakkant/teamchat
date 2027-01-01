// Two-step sign-in: codes from an authenticator app, recovery codes, and what a reset link may do.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { invitePerson, roomInWindow, signupOwner, sleep, startWorker } from "./helpers.mjs";

const run = promisify(execFile);
let w, owner, mia;
before(async () => {
  w = await startWorker({ APP_NAME: "Night shift" });
  owner = await signupOwner(w, "Ops");
  mia = await invitePerson(w, owner, "default", { name: "Mia" });
});
after(() => w?.stop());

// An authenticator app of its own, not the Worker's code.
function appCode(secret, offset = 0) {
  const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const mac = createHmac("sha1", key).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}
/** Codes change every 30 seconds: don't start a check just before that. */
async function steady(ms = 8000) {
  const left = 30_000 - (Date.now() % 30_000);
  if (left < ms) await sleep(left + 50);
}
const login = (who, extra = {}, password = "password123") =>
  w.api("/api/auth/login", { json: { email: who.user.email, password, ...extra }, raw: true });
async function turnOn(who) {
  const { secret, uri } = await w.api("/api/auth/two-step/setup", { token: who.token, json: { password: "password123" } });
  await steady();
  // The previous code still counts, which leaves the current and the next one for the test.
  const { recoveryCodes } = await w.api("/api/auth/two-step/enable", { token: who.token, json: { code: appCode(secret, -1) } });
  return { secret, uri, recoveryCodes };
}

describe("turning it on", () => {
  let secret;

  test("it's off by default and needs your password", async () => {
    assert.deepEqual(await w.api("/api/auth/two-step", { token: owner.token }), { enabled: false, recoveryCodesLeft: 0 });
    const r = await w.api("/api/auth/two-step/setup", { token: owner.token, json: { password: "not-my-password" }, raw: true });
    assert.equal(r.status, 400);
    assert.equal((await w.api("/api/auth/two-step/setup", { json: { password: "password123" }, raw: true })).status, 401);
  });

  test("nothing changes until the first code is confirmed", async () => {
    const r = await w.api("/api/auth/two-step/setup", { token: owner.token, json: { password: "password123" } });
    secret = r.secret;
    assert.ok(r.uri.startsWith("otpauth://totp/Night%20shift:"), "the app shows this server's name");
    const wrong = appCode(secret) === "000000" ? "111111" : "000000";
    assert.equal((await w.api("/api/auth/two-step/enable", { token: owner.token, json: { code: wrong }, raw: true })).status, 400);
    assert.ok((await login(owner)).data.token);
  });

  test("the first right code turns it on and gives ten recovery codes, stored only sealed or hashed", async () => {
    await steady();
    const { recoveryCodes } = await w.api("/api/auth/two-step/enable", { token: owner.token, json: { code: appCode(secret, -1) } });
    assert.equal(new Set(recoveryCodes).size, 10);
    assert.ok(recoveryCodes.every((c) => /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/.test(c)));
    owner.recovery = recoveryCodes;
    owner.secret = secret;
    const stored = JSON.stringify([w.sql(`SELECT * FROM two_step`), w.sql(`SELECT * FROM two_step_codes`)]);
    assert.ok(!stored.includes(secret));
    for (const c of recoveryCodes) assert.ok(!stored.includes(c.replaceAll("-", "")));
    assert.deepEqual(await w.api("/api/auth/two-step", { token: owner.token }), { enabled: true, recoveryCodesLeft: 10 });
  });

  test("setting it up again can't replace the secret while it's on", async () => {
    assert.equal((await w.api("/api/auth/two-step/setup", { token: owner.token, json: { password: "password123" }, raw: true })).status, 409);
  });
});

describe("signing in", () => {
  test("the password alone isn't enough, and a wrong password doesn't mention the second step", async () => {
    const r = await login(owner);
    assert.equal(r.status, 401);
    assert.equal(r.data.twoStep, true);
    assert.equal(r.data.token, undefined);
    const wrong = await login(owner, { code: appCode(owner.secret) }, "wrong-password");
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.twoStep, undefined);
  });

  test("a code works once, even in several requests at the same moment", async () => {
    await steady();
    const code = appCode(owner.secret);
    const tries = await Promise.all(Array.from({ length: 5 }, () => login(owner, { code })));
    assert.deepEqual(tries.map((r) => r.status).sort(), [200, 401, 401, 401, 401]);
    assert.ok(tries.every((r) => !!r.data.token === (r.status === 200)));
    assert.equal((await login(owner, { code })).status, 401);
    // An older code than the last one used is refused too; the next one is fine, spaces and all.
    assert.equal((await login(owner, { code: appCode(owner.secret, -1) })).status, 401);
    const next = appCode(owner.secret, 1);
    assert.equal((await login(owner, { code: `${next.slice(0, 3)} ${next.slice(3)}` })).status, 200);
  });

  test("a recovery code works once, typed in any style", async () => {
    const r = await login(owner, { code: owner.recovery[0].toLowerCase().replaceAll("-", " ") });
    assert.equal(r.status, 200);
    assert.equal(r.data.recoveryCodesLeft, 9);
    assert.equal((await login(owner, { code: owner.recovery[0] })).status, 401);
  });

  test("other people sign in as before, and can't use your codes", async () => {
    assert.equal((await login(mia)).status, 200);
    const hers = await turnOn(mia);
    assert.equal((await login(mia, { code: owner.recovery[1] })).status, 401);
    assert.equal((await login(mia, { code: hers.recoveryCodes[0] })).status, 200);
    Object.assign(mia, hers);
  });

  test("a device that was signed in already stays signed in", async () => {
    assert.equal((await w.api("/api/me", { token: owner.token })).user.name, "Ops");
  });
});

describe("turning it off and getting back in", () => {
  const script = (...extra) =>
    run("node", ["scripts/reset-owner-password.mjs", "--local", "--config", w.configPath, "--persist-to", w.persistDir, ...extra], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...process.env, CLOUDFLARE_API_TOKEN: "" },
    }).then((r) => r.stdout.match(/#reset=([0-9a-f]{64})/)[1]);

  test("turning it off needs the password and a code", async () => {
    const off = (json) => w.api("/api/auth/two-step/disable", { token: mia.token, json, raw: true });
    assert.equal((await off({ password: "password123" })).status, 400);
    assert.equal((await off({ password: "wrong-password", code: mia.recoveryCodes[1] })).status, 400);
    assert.equal((await off({ password: "password123", code: mia.recoveryCodes[1] })).status, 200);
    assert.equal((await login(mia)).status, 200);
    assert.equal(w.sql(`SELECT COUNT(*) AS n FROM two_step_codes WHERE user_id = '${mia.user.id}'`)[0].n, 0);
  });

  test("a password reset link doesn't skip the second step", async () => {
    const r = await w.api("/api/auth/reset", { json: { token: await script(), password: "password456" } });
    assert.deepEqual(r, { ok: true, twoStep: true });
    assert.equal((await login(owner, {}, "password456")).data.twoStep, true);
    assert.equal((await login(owner, { code: owner.recovery[2] }, "password456")).status, 200);
  });

  test("--turn-off-two-step does, for any account, once the link is used", async () => {
    await turnOn(Object.assign(mia, (await login(mia)).data));
    const token = await script("--turn-off-two-step", "--email", mia.user.email);
    assert.equal((await login(mia)).data.twoStep, true, "making the link changes nothing yet");
    assert.ok((await w.api("/api/auth/reset", { json: { token, password: "password789" } })).token);
    assert.equal((await login(mia, {}, "password789")).status, 200);
  });

  test("guessing stops after 20 tries an hour, even for a right code", async () => {
    await roomInWindow(3600_000);
    w.sql(`DELETE FROM rate_limits`);
    const tries = await Promise.all(Array.from({ length: 24 }, (_, i) => login(owner, { code: String(100000 + i) }, "password456")));
    assert.equal(tries.filter((r) => r.status === 401).length, 20);
    assert.equal((await login(owner, { code: owner.recovery[3] }, "password456")).status, 429);
  });
});
