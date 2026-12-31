// The local Workers runtime can't store Durable Objects in a jurisdiction, so this uses a stand-in
// that records which namespace was asked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { channelStub, storedChannelStorage } from "../../src/channel-storage";
import type { Env } from "../../src/types";
import { fakeEnv } from "./fake-env";

function setup(setting: string | undefined, { existing = false } = {}) {
  const f = fakeEnv({ DATA_JURISDICTION: setting });
  // fakeEnv adds its user after the migrations, like a server on its first day.
  if (existing) f.sql(`INSERT INTO server_keys (name, value, created_at) VALUES ('channel_storage', '', 0)`);
  const used: string[] = [];
  const namespace = (where: string) => ({
    idFromName: (n: string) => n,
    get: (id: string) => (used.push(`${where}:${id}`), {}),
  });
  (f.env as { CHANNEL: unknown }).CHANNEL = { ...namespace("default"), jurisdiction: (j: string) => namespace(j) };
  return { ...f, used };
}

test("without the setting, channels are stored as before", async () => {
  const { env, used } = setup(undefined);
  await channelStub(env, "c1");
  assert.deepEqual(used, ["default:c1"]);
});

test("a new server with DATA_JURISDICTION=eu stores every channel in the EU", async () => {
  const { env, used } = setup("eu");
  await channelStub(env, "c1");
  await channelStub(env, "c2");
  assert.deepEqual(used, ["eu:c1", "eu:c2"]);
  assert.equal(await storedChannelStorage(env), "eu");
});

test("turning it on for an existing server is ignored, so its chat history doesn't disappear", async () => {
  const { env, used } = setup("eu", { existing: true });
  await channelStub(env, "c1");
  assert.deepEqual(used, ["default:c1"]);
});

test("removing the setting later keeps using the EU channels", async () => {
  const { env, used } = setup("eu");
  await channelStub(env, "c1");
  const later = { ...env, DB: { prepare: env.DB.prepare, batch: env.DB.batch }, DATA_JURISDICTION: "" } as unknown as Env; // a new isolate
  await channelStub(later, "c1");
  assert.deepEqual(used, ["eu:c1", "eu:c1"]);
});

test("a typing mistake is an error, not a server that quietly stores data elsewhere", async () => {
  const { env, used } = setup("europe");
  await assert.rejects(channelStub(env, "c1"), /DATA_JURISDICTION/);
  assert.deepEqual(used, []);
  assert.equal(await storedChannelStorage(env), null);
});
