import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPassword, signValue, verifyPassword, verifyValue } from "../../src/auth";

test("passwords are salted and verified", async () => {
  const h1 = await hashPassword("correct horse");
  const h2 = await hashPassword("correct horse");
  assert.notEqual(h1, h2, "different salt each time");
  assert.equal(await verifyPassword("correct horse", h1), true);
  assert.equal(await verifyPassword("wrong", h1), false);
});

test("signed values verify, and expire", async () => {
  const v = await signValue({ t: "ws", ch: "c1", exp: Date.now() + 60_000 }, "secret");
  assert.deepEqual((await verifyValue<{ t: string; ch: string; exp: number }>(v, "secret"))?.ch, "c1");
  assert.equal(await verifyValue(v, "other-secret"), null, "wrong key");
  const old = await signValue({ t: "ws", exp: Date.now() - 1 }, "secret");
  assert.equal(await verifyValue(old, "secret"), null, "expired");
});

test("a signed value can't be edited", async () => {
  const v = await signValue({ t: "file", key: "a/b", exp: Date.now() + 60_000 }, "secret");
  const [, sig] = v.split(".");
  const forged = Buffer.from(JSON.stringify({ t: "file", key: "other/c", exp: Date.now() + 60_000 })).toString("base64url");
  assert.equal(await verifyValue(`${forged}.${sig}`, "secret"), null);
  assert.equal(await verifyValue("garbage", "secret"), null);
});
