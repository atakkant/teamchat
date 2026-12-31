import type { Env } from "./types";

/**
 * Finds a channel's Durable Object. With DATA_JURISDICTION=eu, a new server keeps its channels
 * (messages, files' links, live connections) in the EU.
 *
 * The same name in another jurisdiction is a different, empty object. So the first use fixes the
 * choice in the database, and a later change of the setting is ignored instead of hiding every
 * channel's history.
 */
type Storage = "" | "eu";
const known = new WeakMap<object, Storage>();

function wanted(env: Env): Storage {
  const v = (env.DATA_JURISDICTION ?? "").trim().toLowerCase();
  if (v !== "" && v !== "eu") throw new Error(`DATA_JURISDICTION can be "eu" or empty, not "${v}"`);
  return v;
}

export async function storedChannelStorage(env: Env): Promise<Storage | null> {
  const row = await env.DB.prepare(`SELECT value FROM server_keys WHERE name = 'channel_storage'`).first<{ value: Storage }>();
  return row?.value ?? null;
}

async function channelStorage(env: Env): Promise<Storage> {
  const cached = known.get(env.DB);
  if (cached !== undefined) return cached;
  let stored = await storedChannelStorage(env);
  if (stored === null) {
    await env.DB.prepare(`INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('channel_storage', ?, ?)`)
      .bind(wanted(env), Date.now())
      .run();
    stored = (await storedChannelStorage(env)) ?? "";
  }
  if ((env.DATA_JURISDICTION ?? "").trim().toLowerCase() !== stored) {
    console.warn(`DATA_JURISDICTION is ignored: this server's channels are already stored ${stored ? `in "${stored}"` : "without a restriction"}`);
  }
  known.set(env.DB, stored);
  return stored;
}

export async function channelStub(env: Env, channelId: string): Promise<DurableObjectStub> {
  const storage = await channelStorage(env);
  const ns = storage ? env.CHANNEL.jurisdiction(storage) : env.CHANNEL;
  return ns.get(ns.idFromName(channelId));
}
