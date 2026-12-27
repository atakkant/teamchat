import { signValue, verifyValue } from "./auth";
import { monitorUrlProblem } from "./alerts";
import { type SendResult, resultOf, send } from "./delivery";
import { seal, unseal } from "./secrets";
import type { AlertInfo, Env, NotifyJob, Severity } from "./types";
import { type WebPushSub, sendWebPush } from "./webpush";

/**
 * Phone alerts without the native app. Alongside Expo pushes, each notification also goes to:
 *  - the person's browsers that turned on web push (the web app installed as a PWA on a phone works
 *    too), with an Acknowledge button on alerts;
 *  - their alert routes: an ntfy topic (ntfy.sh or self-hosted) or a Telegram chat. A route gets
 *    critical alerts only, or critical and warning alerts, RESOLVED and agents' incident updates.
 *    Critical and warning alerts have an Acknowledge action.
 * Reminders for unacknowledged critical alerts go through the same path, so they re-push everywhere.
 */

const SEVERITY_ICON: Record<Severity, string> = { critical: "🔴", warning: "🟠", info: "🔵", resolved: "✅" };
export const MAX_ROUTES_PER_USER = 10;
export const MAX_WEB_PUSH_PER_USER = 10;

// ---------- Acknowledge links ----------

interface AckClaims {
  k: "ack";
  c: string; // channel
  m: string; // message
  u: string; // user who'll be shown as acknowledging
  exp: number;
}

/** A separate key from session tokens, so an ack link can never be used as anything else. */
const ackSecret = (env: Env) => `${env.JWT_SECRET}:ack-links`;

export function ackToken(env: Env, channelId: string, messageId: string, userId: string, now = Date.now()) {
  return signValue({ k: "ack", c: channelId, m: messageId, u: userId, exp: now + 24 * 3600_000 }, ackSecret(env));
}

export async function verifyAckToken(env: Env, token: string): Promise<AckClaims | null> {
  const claims = await verifyValue<AckClaims>(token, ackSecret(env));
  return claims?.k === "ack" && typeof claims.c === "string" && typeof claims.m === "string" && typeof claims.u === "string" ? claims : null;
}

// ---------- This server's public URL (queue jobs have no request to read it from) ----------

export async function rememberOrigin(env: Env, origin: string) {
  if (env.PUBLIC_URL) return;
  await env.DB.prepare(
    `INSERT INTO server_keys (name, value, created_at) VALUES ('origin', ?1, ?2)
     ON CONFLICT(name) DO UPDATE SET value = ?1 WHERE value != ?1`,
  )
    .bind(origin, Date.now())
    .run();
}

export async function serverOrigin(env: Env): Promise<string | null> {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/+$/, "");
  return (await env.DB.prepare(`SELECT value FROM server_keys WHERE name = 'origin'`).first<{ value: string }>())?.value ?? null;
}

// ---------- Routes: validation ----------

export type RouteKind = "ntfy" | "telegram";
export interface NtfyConfig {
  server: string;
  topic: string;
  token?: string;
}
export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export class RouteError extends Error {}

/** Checks an ntfy server URL: https, public host (no SSRF into private networks). */
export function ntfyServerProblem(env: Env, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The ntfy server must be a URL, like https://ntfy.sh";
  }
  if (env.PUSH_TEST_ORIGIN && url.origin === env.PUSH_TEST_ORIGIN) return null;
  if (url.protocol !== "https:") return "The ntfy server must use https";
  if (url.username || url.password) return "Put the access token in its own field, not in the URL";
  return monitorUrlProblem(url);
}

export function validateRoute(env: Env, kind: unknown, input: Record<string, unknown>): { kind: RouteKind; config: NtfyConfig | TelegramConfig; label: string } {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (kind === "ntfy") {
    const server = (str(input.server) || "https://ntfy.sh").replace(/\/+$/, "");
    const problem = ntfyServerProblem(env, server);
    if (problem) throw new RouteError(problem);
    const topic = str(input.topic);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw new RouteError("The topic can have letters, digits, - and _ (up to 64)");
    const token = str(input.token);
    if (token && !/^[\x21-\x7e]{1,200}$/.test(token)) throw new RouteError("That access token doesn't look right");
    const host = new URL(server).host;
    return { kind, config: { server, topic, ...(token ? { token } : {}) }, label: `ntfy: ${host}/${topic.slice(0, 3)}…` };
  }
  if (kind === "telegram") {
    const botToken = str(input.botToken);
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/.test(botToken)) throw new RouteError("The bot token from @BotFather looks like 123456789:AA…");
    const chatId = str(input.chatId);
    if (!/^-?\d{1,20}$/.test(chatId)) throw new RouteError("The chat id is a number (use Find my chat)");
    return { kind, config: { botToken, chatId }, label: `Telegram: chat …${chatId.slice(-4)}` };
  }
  throw new RouteError("Choose ntfy or telegram");
}

const telegramBase = (env: Env) => (env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");

/** Chats that recently messaged the bot, so people don't have to dig out their chat id. */
export async function telegramChats(env: Env, botToken: string): Promise<{ id: string; name: string }[]> {
  if (!/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/.test(botToken)) throw new RouteError("The bot token from @BotFather looks like 123456789:AA…");
  const res = await fetch(`${telegramBase(env)}/bot${botToken}/getUpdates?limit=50`, { redirect: "manual" });
  if (res.status === 401 || res.status === 404) throw new RouteError("Telegram doesn't know that bot token");
  if (!res.ok) throw new RouteError(`Telegram answered ${res.status}`);
  const data = (await res.json()) as { result?: { message?: { chat?: { id: number; title?: string; first_name?: string; username?: string } } }[] };
  const chats = new Map<string, string>();
  for (const u of data.result ?? []) {
    const c = u.message?.chat;
    if (c) chats.set(String(c.id), c.title || c.first_name || c.username || String(c.id));
  }
  return [...chats].map(([id, name]) => ({ id, name: name.slice(0, 60) }));
}

// ---------- Sending ----------

export interface PhoneAlert {
  severity: Severity;
  title: string;
  body: string;
  ackUrl: string | null; // POST to acknowledge (ntfy action); the GET page is the same URL
  openUrl: string | null;
}

async function sendNtfy(c: NtfyConfig, a: PhoneAlert): Promise<Response> {
  const priority = a.severity === "critical" ? 5 : a.severity === "warning" ? 4 : 3;
  const body = {
    topic: c.topic,
    title: `${SEVERITY_ICON[a.severity]} ${a.title}`.slice(0, 250),
    message: a.body.slice(0, 1000) || a.title,
    priority,
    tags: [a.severity],
    ...(a.openUrl ? { click: a.openUrl } : {}),
    ...(a.ackUrl ? { actions: [{ action: "http", label: "Acknowledge", url: a.ackUrl, method: "POST", clear: true }] } : {}),
  };
  return send(`${c.server}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function sendTelegram(env: Env, c: TelegramConfig, a: PhoneAlert): Promise<Response> {
  const text = `${SEVERITY_ICON[a.severity]} ${a.title}\n\n${a.body}`.slice(0, 3500);
  const buttons = [
    ...(a.ackUrl?.startsWith("https://") ? [{ text: "Acknowledge", url: a.ackUrl }] : []),
    ...(a.openUrl?.startsWith("https://") ? [{ text: "Open", url: a.openUrl }] : []),
  ];
  return send(`${telegramBase(env)}/bot${c.botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: c.chatId,
      text,
      disable_web_page_preview: true,
      ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
    }),
  });
}

interface RouteRow {
  id: string;
  user_id: string;
  kind: RouteKind;
  config: string;
  min_severity: "critical" | "warning";
}

export async function sendToRoute(env: Env, route: RouteRow, a: PhoneAlert): Promise<SendResult> {
  const service = route.kind === "ntfy" ? "ntfy" : "Telegram";
  let result: SendResult;
  let error: string | null = null;
  const raw = await unseal(env, route.config);
  if (!raw) {
    result = "permanent";
    error = "Its settings can't be read any more (was JWT_SECRET changed?). Remove it and add it again.";
  } else {
    try {
      const config = JSON.parse(raw) as NtfyConfig | TelegramConfig;
      const res = await (route.kind === "ntfy" ? sendNtfy(config as NtfyConfig, a) : sendTelegram(env, config as TelegramConfig, a));
      result = resultOf(res.status);
      if (result !== "ok") error = `${service} answered ${res.status}`;
    } catch (err) {
      console.error("Alert route failed", route.kind, String(err));
      result = "temporary";
      error = `${service} couldn't be reached`;
    }
  }
  if (error) console.error("Alert route failed", route.id, error);
  // Only for the list in the app: failing to write it says nothing about the send.
  try {
    await env.DB.prepare(`UPDATE alert_routes SET last_ok = COALESCE(?, last_ok), last_error = ? WHERE id = ?`)
      .bind(error ? null : Date.now(), error, route.id)
      .run();
  } catch (err) {
    console.error("Couldn't record a route's result", err);
  }
  return result;
}

export async function sealRouteConfig(env: Env, config: NtfyConfig | TelegramConfig) {
  return seal(env, JSON.stringify(config));
}

function routeWants(min: "critical" | "warning", alert: AlertInfo): boolean {
  if (alert.severity === "critical") return true;
  if (min === "critical") return false;
  // An info alert about an incident is an agent's update on it (post_incident_update). Others, like
  // "Deployed v2", and AI triage notes (chat messages) don't go to routes.
  return alert.severity !== "info" || !!alert.incidentId;
}

async function inBatches<T>(env: Env, userIds: string[], sql: (ph: string) => string, extra: unknown[] = []): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < userIds.length; i += 90) {
    const ids = userIds.slice(i, i + 90);
    const { results } = await env.DB.prepare(sql(ids.map(() => "?").join(",")))
      .bind(...ids, ...extra)
      .all<T>();
    out.push(...results);
  }
  return out;
}

type Browser = WebPushSub & { user_id: string };

export interface PhoneDestinations {
  browsers: Browser[];
  routes: RouteRow[];
  origin: string | null;
  workspaceId: string;
}

/** These people's browsers and the alert routes that want this message. Throws if D1 can't be read. */
export async function phoneDestinations(env: Env, job: NotifyJob, userIds: string[]): Promise<PhoneDestinations> {
  const alert = job.message.alert;
  const [origin, channel, browsers, routes] = await Promise.all([
    serverOrigin(env),
    env.DB.prepare(`SELECT workspace_id FROM channels WHERE id = ?`).bind(job.channelId).first<{ workspace_id: string }>(),
    inBatches<Browser>(
      env,
      userIds,
      (ph) => `SELECT w.endpoint, w.p256dh, w.auth, w.user_id FROM web_push_subscriptions w LEFT JOIN sessions s ON s.id = w.session_id
               WHERE w.user_id IN (${ph}) AND (w.session_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at > ?))`,
      [Date.now()],
    ),
    alert ? inBatches<RouteRow>(env, userIds, (ph) => `SELECT id, user_id, kind, config, min_severity FROM alert_routes WHERE user_id IN (${ph})`) : [],
  ]);
  return { origin, workspaceId: channel?.workspace_id ?? "", browsers, routes: routes.filter((r) => routeWants(r.min_severity, alert!)) };
}

/** Sends one notification to them. Never throws; returns the endpoints and route ids worth trying again. */
export async function deliverPhone(env: Env, job: NotifyJob, to: PhoneDestinations, push: { title: string; body: string }): Promise<string[]> {
  const alert = job.message.alert;
  const urgent = alert?.severity === "critical" || alert?.severity === "warning";
  const open = `/#open=${to.workspaceId}:${job.channelId}`;
  const again: string[] = [];
  const gone: string[] = [];

  const tokens = new Map<string, Promise<string>>();
  const tokenFor = async (userId: string) => {
    if (!urgent) return null;
    if (!tokens.has(userId)) tokens.set(userId, ackToken(env, job.channelId, job.message.id, userId));
    return tokens.get(userId)!;
  };
  const attempt = async (id: string, go: () => Promise<SendResult>) => {
    const result = await go().catch((err): SendResult => (console.error("Phone delivery failed", err), "temporary"));
    if (result === "temporary") again.push(id);
    if (result === "gone") gone.push(id);
  };

  await Promise.all([
    ...to.browsers.map((b) =>
      attempt(b.endpoint, async () =>
        sendWebPush(
          env,
          b,
          { title: push.title, body: push.body, tag: job.message.id, severity: alert?.severity ?? null, url: open, ackToken: await tokenFor(b.user_id) },
          { urgency: alert?.severity === "critical" || job.channelKind === "dm" ? "high" : "normal", topic: job.message.id.replace(/-/g, "").slice(0, 32) },
        ),
      ),
    ),
    ...to.routes.map((r) =>
      attempt(r.id, async () => {
        const t = await tokenFor(r.user_id);
        return sendToRoute(env, r, {
          severity: alert!.severity,
          title: push.title.replace(/^(Reminder \d+: )?\S+ /, "$1"), // the route adds its own icon
          body: push.body,
          ackUrl: t && to.origin ? `${to.origin}/api/push/ack?t=${encodeURIComponent(t)}` : null,
          openUrl: to.origin ? to.origin + open : null,
        });
      }),
    ),
  ]);
  if (gone.length) {
    await env.DB.prepare(`DELETE FROM web_push_subscriptions WHERE endpoint IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(gone))
      .run()
      .catch((err) => console.error("Couldn't remove expired subscriptions", err));
  }
  return again;
}
