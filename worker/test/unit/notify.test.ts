import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { handleNotifyBatch } from "../../src/notify";
import { sealRouteConfig } from "../../src/phone";
import type { AlertInfo, NotifyJob } from "../../src/types";
import { fakeEnv } from "./fake-env";

type Fake = ReturnType<typeof fakeEnv>;
interface Sent {
  to: "expo" | "ntfy" | "telegram" | "webpush";
  url: string;
  body: any;
}

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const kindOf = (url: string): Sent["to"] =>
  url.includes("exp.host") ? "expo" : url.includes("api.telegram.org") ? "telegram" : url.includes("ntfy") ? "ntfy" : "webpush";

/** Stands in for the push services. answer() can return a status, or throw like a network error; undefined is success. */
function services(answer: (s: Sent) => number | Response | undefined = () => undefined) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    const to = kindOf(String(input));
    const s: Sent = { to, url: String(input), body: to === "webpush" ? null : JSON.parse(init.body as string) };
    sent.push(s);
    const a = answer(s);
    if (a instanceof Response) return a;
    if (a && a >= 300) return new Response("no", { status: a });
    return to === "expo" ? Response.json({ data: s.body.map(() => ({ status: "ok" })) }) : new Response("{}", { status: to === "webpush" ? 201 : 200 });
  }) as typeof fetch;
  return { sent, count: (to: Sent["to"]) => sent.filter((s) => s.to === to).length };
}

async function addRoute(f: Fake, id: string, kind: "ntfy" | "telegram", min: "critical" | "warning") {
  const config = kind === "ntfy" ? { server: "https://ntfy.example.com", topic: id } : { botToken: `123456789:${"A".repeat(35)}`, chatId: "42" };
  f.sql(
    `INSERT INTO alert_routes (id, user_id, kind, label, config, min_severity, created_at) VALUES (?, 'u1', ?, 'x', ?, ?, 0)`,
    id, kind, await sealRouteConfig(f.env, config), min,
  );
}

function job(alert: AlertInfo | null, over: Partial<NotifyJob> = {}): NotifyJob {
  return {
    channelId: "prod", channelName: "prod", channelKind: "private", onlineUserIds: [],
    message: { id: "11111111-1111-4111-8111-111111111111", channelId: "prod", userId: "bot:hook:h1", userName: "Shop", text: "details", attachment: null, alert, createdAt: 0 },
    ...over,
  };
}

/** Runs one queue message; says whether it was acknowledged or sent back. */
async function run(f: Fake, body: unknown, attempts = 1) {
  const result = { acked: false, retried: false, delay: 0 };
  const msg = {
    body, attempts,
    ack: () => void (result.acked = true),
    retry: (o?: { delaySeconds?: number }) => void ((result.retried = true), (result.delay = o?.delaySeconds ?? 0)),
  };
  await handleNotifyBatch({ messages: [msg] } as never, f.env);
  return result;
}

const critical: AlertInfo = { severity: "critical", title: "DB down", source: "Shop" };

test("an agent's update reaches ntfy and Telegram: normal priority, no Acknowledge button", async () => {
  const f = fakeEnv({ PUBLIC_URL: "https://chat.example.com" });
  await addRoute(f, "all", "ntfy", "warning");
  await addRoute(f, "tg", "telegram", "warning");
  await addRoute(f, "urgent", "ntfy", "critical");
  const s = services();
  await run(f, job({ severity: "info", title: "Update: DB down", source: "Claude", incidentId: "i1" }));
  assert.deepEqual(s.sent.filter((x) => x.to === "ntfy").map((x) => x.body.topic), ["all"], "critical-only routes don't get updates");
  const ntfy = s.sent.find((x) => x.to === "ntfy")!.body;
  assert.equal(ntfy.priority, 3);
  assert.equal(ntfy.actions, undefined);
  assert.equal(ntfy.title, "🔵 Update: DB down");
  const tg = s.sent.find((x) => x.to === "telegram")!.body;
  assert.match(tg.text, /Update: DB down/);
  assert.ok(!JSON.stringify(tg).includes("Acknowledge"));
});

test("other info alerts, chat and triage notes stay out of ntfy and Telegram", async () => {
  const f = fakeEnv();
  await addRoute(f, "all", "ntfy", "warning");
  await addRoute(f, "tg", "telegram", "warning");
  f.sql(`UPDATE channels SET notify = 'all' WHERE id = 'prod'`);
  const s = services();
  await run(f, job({ severity: "info", title: "Deployed", source: "CI" }));
  await run(f, job(null));
  assert.equal(s.sent.length, 0);
  await run(f, job(critical));
  assert.equal(s.sent.length, 2);
});

// ---------- Retries ----------

async function addBrowser(f: Fake, name: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const p256dh = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer).toString("base64url");
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  f.sql(`INSERT INTO web_push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, 'u1', ?, ?, 0)`, `https://fcm.googleapis.com/${name}`, p256dh, auth);
}

/** One person with a phone (two apps), two browsers, ntfy and Telegram. */
async function everything() {
  const f = fakeEnv();
  for (const t of ["phone1", "phone2"]) f.sql(`INSERT INTO push_tokens (token, user_id, platform, updated_at) VALUES (?, 'u1', 'android', 0)`, `ExponentPushToken[${t}]`);
  await addBrowser(f, "laptop");
  await addBrowser(f, "tablet");
  await addRoute(f, "n", "ntfy", "warning");
  await addRoute(f, "t", "telegram", "warning");
  return f;
}
const warning: AlertInfo = { severity: "warning", title: "Disk 85%", source: "Shop" };
const tokens = (s: Sent) => s.body.map((m: { to: string }) => m.to.slice(18, -1));

/** Runs what was queued since, as the queue would. */
async function drain(f: Fake) {
  for (const q of f.queued.splice(0)) await run(f, q.body);
}

const FAILURES: [string, () => number][] = [
  ["a network error", () => { throw new TypeError("Network connection lost."); }],
  ["429", () => 429],
  ["503", () => 503],
];
for (const [name, fail] of FAILURES) {
  for (const [what, is] of [
    ["ntfy", (s: Sent) => s.to === "ntfy"],
    ["Telegram", (s: Sent) => s.to === "telegram"],
    ["one browser", (s: Sent) => s.url.endsWith("/laptop")],
    ["Expo", (s: Sent) => s.to === "expo"],
  ] as [string, (s: Sent) => boolean][]) {
    test(`${what} failing once with ${name}: only it is sent again, once`, async () => {
      const f = await everything();
      let down = true;
      const s = services((x) => (down && is(x) ? fail() : undefined));
      assert.deepEqual(await run(f, job(warning)), { acked: true, retried: false, delay: 0 });
      assert.equal(s.sent.length, 5, "all five requests were made");
      assert.equal(f.queued.length, 1);
      assert.equal(f.queued[0].options.delaySeconds, 10);
      down = false;
      s.sent.length = 0;
      await drain(f);
      assert.equal(s.sent.length, 1);
      assert.ok(is(s.sent[0]));
      assert.equal(f.queued.length, 0, "it worked, so that's it");
    });
  }
}

test("permanent errors aren't retried; an expired subscription is removed", async () => {
  const f = await everything();
  services((s) => (s.url.endsWith("/laptop") ? 410 : s.url.endsWith("/tablet") ? 403 : s.to === "ntfy" ? 401 : 400));
  await run(f, job(warning));
  assert.equal(f.queued.length, 0);
  assert.deepEqual(f.sql(`SELECT endpoint FROM web_push_subscriptions`).map((r) => r.endpoint), ["https://fcm.googleapis.com/tablet"]);
  assert.match(String(f.sql(`SELECT last_error FROM alert_routes WHERE id = 'n'`)[0].last_error), /401/);
});

test("it keeps trying with longer waits, then stops", async () => {
  const f = await everything();
  const s = services((x) => (x.to === "ntfy" ? 500 : undefined));
  await run(f, job(warning));
  const delays = [];
  while (f.queued.length) {
    delays.push(f.queued[0].options.delaySeconds);
    await drain(f);
  }
  assert.deepEqual(delays, [10, 30, 120, 300, 600]);
  assert.equal(s.count("ntfy"), 6);
  assert.equal(s.count("expo") + s.count("telegram") + s.count("webpush"), 4);
});

test("Expo tells apart each phone: only the one it couldn't take now is sent again", async () => {
  const f = await everything();
  let first = true;
  const s = services((x) => {
    if (x.to !== "expo" || !first) return undefined;
    first = false;
    return Response.json({ data: [{ status: "ok" }, { status: "error", details: { error: "MessageRateExceeded" } }] });
  });
  await run(f, job(warning));
  await drain(f);
  const expo = s.sent.filter((x) => x.to === "expo").map(tokens);
  assert.deepEqual(expo, [["phone1", "phone2"], ["phone2"]]);
});

test("a retry is dropped when the incident was handled meanwhile, or the route or person is gone", async () => {
  for (const change of [
    `UPDATE incidents SET status = 'acknowledged'`,
    `UPDATE incidents SET status = 'resolved'`,
    `DELETE FROM alert_routes`,
    `DELETE FROM memberships`,
  ]) {
    const f = await everything();
    f.sql(
      `INSERT INTO incidents (id, workspace_id, channel_id, source_type, source_id, source_name, group_key, title, severity, status, opened_at, last_alert_at, alert_count)
       VALUES ('i1', 'default', 'prod', 'webhook', 'hook:h1', 'Shop', 'k', 'Disk', 'warning', 'open', 0, 0, 1)`,
    );
    let down = true;
    const s = services((x) => (down && x.to === "ntfy" ? 503 : undefined));
    await run(f, job({ ...warning, incidentId: "i1" }));
    f.sql(change);
    down = false;
    s.sent.length = 0;
    await drain(f);
    assert.equal(s.sent.length, 0, change);
  }
});

test("failing to look up who to notify sends the whole job back, with nothing sent", async () => {
  const f = await everything();
  const s = services();
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = ((q: string) => {
    if (q.includes("alert_routes")) throw new Error("D1 is down");
    return prepare(q);
  }) as never;
  const r = await run(f, job(critical), 2);
  assert.deepEqual(r, { acked: false, retried: true, delay: 30 });
  assert.equal(s.sent.length, 0);
});

test("a send that worked isn't repeated because noting it down failed", async () => {
  const f = await everything();
  const s = services();
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = ((q: string) => {
    if (q.includes("last_ok")) throw new Error("D1 is down");
    return prepare(q);
  }) as never;
  assert.equal((await run(f, job(critical))).acked, true);
  assert.equal(f.queued.length, 0);
  assert.equal(s.sent.length, 5);
});
