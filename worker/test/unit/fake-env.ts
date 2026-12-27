// An in-memory stand-in for the Worker's bindings, so unit tests can make a post fail on purpose or
// race two alerts, which `wrangler dev` can't do on demand. D1 is a real SQLite database with the
// real migrations applied; the channel and the queue only record what they were given.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AlertInfo, Env } from "../../src/types";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "migrations");

type Row = Record<string, unknown>;

/** node:sqlite only binds plain `?`, so D1's numbered parameters (?1) are expanded first. */
function expand(sql: string, args: unknown[]): [string, never[]] {
  let next = 0;
  const out: unknown[] = [];
  const text = sql.replace(/\?(\d+)?/g, (_m, n?: string) => {
    out.push(args[n ? Number(n) - 1 : next++]);
    return "?";
  });
  if (out.some((v) => v === undefined)) throw new Error(`D1 doesn't accept undefined: ${sql}`);
  return [text, out as never[]];
}

function fakeD1(db: DatabaseSync) {
  const statement = (sql: string, args: unknown[] = []) => {
    const rows = () => {
      const [text, values] = expand(sql, args);
      return db.prepare(text).all(...values) as Row[];
    };
    // Every call yields first, like the real binding, so concurrent handlers interleave.
    const later = async <T>(fn: () => T) => {
      await new Promise((r) => setImmediate(r));
      return fn();
    };
    return {
      bind: (...a: unknown[]) => statement(sql, a),
      first: () => later(() => rows()[0] ?? null),
      all: () => later(() => ({ results: rows() })),
      run: () => later(() => ({ results: rows() })),
    };
  };
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: ReturnType<typeof statement>[]) => {
      const out = [];
      for (const s of list) out.push(await s.run());
      return out;
    },
  };
}

export interface Posted {
  id: string;
  text: string;
  userId: string;
  alert: AlertInfo | null;
  remind?: boolean;
}

export function fakeEnv(vars: Partial<Env> = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  const sql = (q: string, ...args: unknown[]) => db.prepare(q).all(...(args as never[])) as Row[];

  const posts: Posted[] = [];
  const queued: any[] = [];
  /** How many of the next posts fail, and how: the call throws, answers 500, or posts but the answer is lost. */
  const failing = { count: 0, how: "error" as "throw" | "error" | "lost" };

  const channelFetch = async (url: string, init: RequestInit) => {
    await new Promise((r) => setTimeout(r, 5));
    if (!url.endsWith("/post")) return Response.json({ ok: true });
    const fail = failing.count > 0 && failing.count--;
    if (fail && failing.how === "throw") throw new Error("Network connection lost.");
    if (fail && failing.how === "error") return Response.json({ error: "nope" }, { status: 500 });
    const body = JSON.parse(init.body as string) as { text: string; alert: AlertInfo | null; id?: string; remind?: boolean };
    const userId = (init.headers as Record<string, string>)["X-User-Id"];
    const channelId = (init.headers as Record<string, string>)["X-Channel-Id"];
    let msg = posts.find((p) => p.id === body.id);
    if (!msg) {
      msg = { id: body.id ?? crypto.randomUUID(), text: body.text, userId, alert: body.alert, remind: body.remind };
      posts.push(msg);
      // What the real channel does for critical alerts (trackAlert in channel.ts).
      if (body.alert?.severity === "critical" && body.remind !== false) {
        sql(
          `INSERT INTO pending_alerts (message_id, channel_id, source_id, alert_key, title, text, source_name, created_at, last_notified, incident_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          msg.id, channelId, userId, body.alert.key ?? null, body.alert.title, body.text, body.alert.source, Date.now(), Date.now(), body.alert.incidentId ?? null,
        );
      }
    }
    if (fail) throw new Error("Network connection lost."); // "lost": it was posted, but nobody heard back
    return Response.json({ message: msg });
  };

  const env = {
    DB: fakeD1(db),
    CHANNEL: { idFromName: (n: string) => n, get: () => ({ fetch: channelFetch }) },
    NOTIFY_QUEUE: {
      send: async (body: unknown, options?: unknown) => void queued.push({ body, options }),
      sendBatch: async (list: { body: unknown }[]) => void queued.push(...list),
    },
    JWT_SECRET: "test-secret-not-for-production",
    ...vars,
  } as unknown as Env;

  sql(`INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'ops@example.com', 'Ops', 'x', 0)`);
  sql(`INSERT INTO channels (id, name, kind, created_by, created_at, workspace_id) VALUES ('prod', 'prod', 'private', 'u1', 0, 'default')`);
  sql(`INSERT INTO memberships (channel_id, user_id, joined_at) VALUES ('prod', 'u1', 0)`);
  return { env, sql, posts, queued, failing };
}
