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
