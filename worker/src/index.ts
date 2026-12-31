import { bearerToken, hashPassword, signValue, verifyPassword, verifyValue } from "./auth";
import { InvalidAlertJson, checkUrl, monitorUrlProblem, newToken, parseAlertPayload, postAlert, runMonitors, sha256Hex } from "./alerts";
import { channelStub } from "./channel-storage";
import { health, recordCronRun } from "./health";
import { checkHeartbeats, recordPing } from "./heartbeats";
import { cleanupLimits, hit, isLimited } from "./limits";
import { handleNotifyBatch, runReminders } from "./notify";
import {
  authenticate,
  createSession,
  deviceLabel,
  listSessions,
  revokeAllSessions,
  revokeSession,
  sessionById,
  type SessionUser,
} from "./sessions";
import {
  describeToken,
  listMonitors,
  tokenAcknowledge,
  tokenIncidentDetail,
  tokenIncidents,
  tokenResolve,
  tokenUpdate,
} from "./agent-api";
import {
  AlertDeliveryError,
  IncidentError,
  acknowledgeIncident,
  autoResolveIncidents,
  getIncident,
  incidentDetail,
  listIncidents,
  postIncidentUpdate,
  resolveIncident,
} from "./incidents";
import { SCOPES, type Scope, TokenError, generateToken, parseScopes, requireToken } from "./tokens";
import { buildBrief } from "./brief";
import { handleMcp } from "./mcp";
import { registerTriage, resolveProvider } from "./triage";
import {
  MAX_ROUTES_PER_USER,
  MAX_WEB_PUSH_PER_USER,
  RouteError,
  rememberOrigin,
  sealRouteConfig,
  sendToRoute,
  telegramChats,
  validateRoute,
  verifyAckToken,
} from "./phone";
import { otpauthUri } from "./totp";
import { disableTwoStep, enableTwoStep, startTwoStep, twoStepStatus, useTwoStepCode } from "./two-step";
import { endpointProblem, sendWebPush, vapidKeys } from "./webpush";

registerTriage();
import type { Attachment, Env, QueueJob } from "./types";

export { ChannelRoom } from "./channel";

const MAX_WEBHOOK_BODY = 64 * 1024;
// A browser webhook's URL is in a public web page, so anyone can post to it. It can't page people
// (critical becomes warning) or close incidents (resolved is ignored), and it's limited to this many
// alerts a minute and this many new incidents and info messages an hour.
const BROWSER_ALERTS_PER_MINUTE = 20;
const BROWSER_NEW_PER_HOUR = 20;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const WS_TICKET_TTL_MS = 60_000;
const FILE_LINK_TTL_MS = 2 * 60_000;
const DEFAULT_WORKSPACE = "default";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "local";
}

let dummyHash: Promise<string> | null = null;
/** A real password hash of nothing in particular, to spend the same time on unknown emails. */
function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(crypto.randomUUID());
  return dummyHash;
}

async function limit(env: Env, key: string, max: number, windowMs: number, message: string) {
  if (!(await hit(env, key, max, windowMs))) throw new HttpError(429, message);
}

async function requireUser(req: Request, env: Env): Promise<SessionUser> {
  const token = bearerToken(req);
  const user = token ? await authenticate(env, token) : null;
  if (!user) throw new HttpError(401, "Not signed in");
  return user;
}

// ---------- Workspaces and roles ----------

type Role = "owner" | "admin" | "member";
const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 };
const isAdmin = (r: Role) => RANK[r] >= RANK.admin;

interface WorkspaceRow {
  id: string;
  name: string;
  general_channel_id: string;
  role: Role;
}

async function requireWorkspace(env: Env, workspaceId: string, userId: string, min: Role = "member"): Promise<WorkspaceRow> {
  const ws = await env.DB.prepare(
    `SELECT w.id, w.name, w.general_channel_id, wm.role FROM workspaces w
     JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ? WHERE w.id = ?`,
  )
    .bind(userId, workspaceId)
    .first<WorkspaceRow>();
  if (!ws) throw new HttpError(403, "You're not a member of this workspace");
  if (RANK[ws.role] < RANK[min]) throw new HttpError(403, `Only workspace ${min}s can do that`);
  return ws;
}

/** The workspace a request means: the one it names, else the first one the person joined. */
async function pickWorkspace(env: Env, userId: string, workspaceId?: string | null): Promise<WorkspaceRow> {
  if (workspaceId) return requireWorkspace(env, workspaceId, userId);
  const ws = await env.DB.prepare(
    `SELECT w.id, w.name, w.general_channel_id, wm.role FROM workspaces w
     JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ? ORDER BY wm.joined_at LIMIT 1`,
  )
    .bind(userId)
    .first<WorkspaceRow>();
  if (!ws) throw new HttpError(403, "You're not in any workspace. Ask an admin for an invite link.");
  return ws;
}

async function joinWorkspace(env: Env, workspaceId: string, userId: string, role: Role): Promise<void> {
  const ws = await env.DB.prepare(`SELECT general_channel_id FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{ general_channel_id: string }>();
  if (!ws) throw new HttpError(404, "Workspace not found");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)`).bind(
      workspaceId,
      userId,
      role,
      now,
    ),
    env.DB.prepare(`INSERT OR IGNORE INTO memberships (channel_id, user_id, joined_at) VALUES (?, ?, ?)`).bind(
      ws.general_channel_id,
      userId,
      now,
    ),
  ]);
}

/**
 * Closes someone's open WebSockets in these channels: all of them (removed from the workspace), one
 * session's (signed out), or all but one session's ("sign out everywhere else").
 */
async function kickFromChannels(
  env: Env,
  userId: string,
  channelIds: string[],
  opts: { session?: string; keepSession?: string } = {},
): Promise<void> {
  const headers: Record<string, string> = { "X-Kick-User": userId };
  if (opts.session) headers["X-Kick-Session"] = opts.session;
  if (opts.keepSession) headers["X-Keep-Session"] = opts.keepSession;
  await Promise.all(
    channelIds.map(async (id) =>
      (await channelStub(env, id))
        .fetch("https://channel/kick", { method: "POST", headers })
        .catch(() => {}),
    ),
  );
}

/** A revoked session's live connections must end too, or a stolen token keeps reading the channels. */
async function kickSessions(env: Env, userId: string, opts: { session?: string; keepSession?: string }): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT channel_id FROM memberships WHERE user_id = ?`).bind(userId).all<{ channel_id: string }>();
  await kickFromChannels(env, userId, results.map((r) => r.channel_id), opts);
}

// ---------- Channels ----------

interface ChannelRow {
  id: string;
  name: string;
  kind: "public" | "private" | "dm";
  workspace_id: string;
  role: Role; // the person's role in the channel's workspace
}

/** The person must be in the channel AND still in its workspace (removing someone from a team cuts access). */
async function requireMember(env: Env, channelId: string, userId: string): Promise<ChannelRow> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.name, c.kind, c.workspace_id, wm.role FROM channels c
     JOIN memberships m ON m.channel_id = c.id AND m.user_id = ?1
     JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = ?1
     WHERE c.id = ?2`,
  )
    .bind(userId, channelId)
    .first<ChannelRow>();
  if (!row) throw new HttpError(403, "You're not a member of this channel");
  return row;
}

/** Alert settings and integrations are for workspace admins: a member can't silence alerts or delete monitors. */
async function requireChannelAdmin(env: Env, channelId: string, userId: string): Promise<ChannelRow> {
  const ch = await requireMember(env, channelId, userId);
  if (!isAdmin(ch.role)) throw new HttpError(403, "Only workspace admins can change alerts and integrations");
  return ch;
}

// Every workspace shares the cron's per-minute capacity (see alerts.ts), so one workspace can't add
// thousands of checks and make everyone else's alerts late.
const MAX_MONITORS_PER_WORKSPACE = 25;
const MAX_HEARTBEATS_PER_WORKSPACE = 50;
const MAX_WORKSPACES_PER_USER = 10;
const MAX_PUSH_TOKENS_PER_USER = 10;
const MAX_TOKENS_PER_WORKSPACE = 20;
const LAST_OWNER = "A workspace needs at least one owner. Make someone else an owner first.";

async function underWorkspaceCap(env: Env, table: "monitors" | "heartbeats", workspaceId: string, max: number, what: string) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM ${table} t JOIN channels c ON c.id = t.channel_id WHERE c.workspace_id = ?`,
  )
    .bind(workspaceId)
    .first<{ n: number }>();
  if ((row?.n ?? 0) >= max) throw new HttpError(403, `A workspace can have up to ${max} ${what}`);
}

/** Reads a request body, refusing it (413) past `max` bytes without reading the rest. */
async function readCapped(req: Request, max: number): Promise<string> {
  if (Number(req.headers.get("Content-Length") ?? 0) > max) throw new HttpError(413, `Payload too large (${Math.round(max / 1024)} KB max)`);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, `Payload too large (${Math.round(max / 1024)} KB max)`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Forwards a request to the channel's Durable Object with the verified identity attached. */
async function toChannel(env: Env, channel: ChannelRow, user: SessionUser, path: string, init: RequestInit = {}) {
  const stub = await channelStub(env, channel.id);
  const headers = new Headers(init.headers);
  headers.delete("Authorization");
  headers.set("X-User-Id", user.sub);
  headers.set("X-User-Name", user.name);
  headers.set("X-Session-Id", user.sid);
  headers.set("X-Channel-Id", channel.id);
  headers.set("X-Channel-Name", channel.name);
  headers.set("X-Channel-Kind", channel.kind);
  headers.set("X-Workspace-Id", channel.workspace_id);
  return stub.fetch(`https://channel${path}`, { ...init, headers });
}

async function addMember(env: Env, channelId: string, userId: string) {
  await env.DB.prepare(`INSERT OR IGNORE INTO memberships (channel_id, user_id, joined_at) VALUES (?, ?, ?)`)
    .bind(channelId, userId, Date.now())
    .run();
}

function cleanName(name: string): string {
  // Display names double as @mention handles, so keep them simple.
  const n = (name ?? "").trim();
  if (!/^[\p{L}\p{N}_.\- ]{1,40}$/u.test(n)) throw new HttpError(400, "Name must be 1-40 letters, numbers, spaces, . _ -");
  return n;
}

function cleanChannelName(name: string): string {
  const n = (name ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!/^[a-z0-9_-]{1,40}$/.test(n)) throw new HttpError(400, "Channel names: 1-40 lowercase letters, numbers, - or _");
  return n;
}

function cleanWorkspaceName(name: string): string {
  const n = (name ?? "").trim();
  if (n.length < 1 || n.length > 60) throw new HttpError(400, "Workspace names are 1-60 characters");
  return n;
}

/** ALLOW_WORKSPACE_CREATION=false stops members creating their own workspaces on this server. */
function workspaceCreationAllowed(env: Env): boolean {
  return (env.ALLOW_WORKSPACE_CREATION ?? "true").trim().toLowerCase() !== "false";
}

/** Uploaded files with these types open in the browser; any other file is sent as a download. */
const INLINE_FILE_TYPES = /^(image\/(png|jpeg|gif|webp)|text\/plain)(;|$)/;

function fileKeyPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

// ---------- Invites ----------

interface InviteRow {
  id: string;
  workspace_id: string;
  role: "admin" | "member";
}

/** Uses up one use of an invite, atomically. Null if it's unknown, expired, revoked or used up. */
async function consumeInvite(env: Env, code: string): Promise<InviteRow | null> {
  return env.DB.prepare(
    `UPDATE invites SET uses = uses + 1
     WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND uses < max_uses
     RETURNING id, workspace_id, role`,
  )
    .bind(await sha256Hex((code ?? "").trim()), Date.now())
    .first<InviteRow>();
}

/** True if `code` is the SETUP_TOKEN secret. Hashing both sides first keeps the comparison constant-time. */
async function isSetupToken(env: Env, code: string | undefined): Promise<boolean> {
  if (!env.SETUP_TOKEN || !code) return false;
  return (await sha256Hex(code.trim())) === (await sha256Hex(env.SETUP_TOKEN.trim()));
}

async function refundInvite(env: Env, id: string) {
  await env.DB.prepare(`UPDATE invites SET uses = uses - 1 WHERE id = ? AND uses > 0`).bind(id).run();
}

async function sessionResponse(env: Env, req: Request, user: { id: string; name: string; email: string }, extra: Record<string, unknown> = {}) {
  const token = await createSession(env, user.id, deviceLabel(req));
  return json({ token, user, ...extra });
}

const TWO_STEP_ATTEMPTS = "Too many codes tried. Wait an hour and try again.";
/** Every try counts, right or wrong, so simultaneous guesses can't slip under the limit. */
async function tryTwoStepCode(env: Env, userId: string, code: string) {
  await limit(env, `two-step:${userId}`, 20, 3600_000, TWO_STEP_ATTEMPTS);
  return useTwoStepCode(env, userId, code);
}

async function requirePassword(env: Env, userId: string, password: unknown) {
  const row = await env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?`).bind(userId).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(typeof password === "string" ? password : "", row.password_hash))) {
    throw new HttpError(400, "Your current password is wrong");
  }
}

/** This server's name, so several TeamChat servers can be told apart. */
function appName(env: Env): string {
  return (env.APP_NAME ?? "").trim().slice(0, 40) || "TeamChat";
}

/** The web app manifest with this server's name: phones show it under the icon. */
async function manifest(req: Request, env: Env): Promise<Response> {
  const res = await env.ASSETS.fetch(req);
  if (!res.ok || req.method !== "GET") return res;
  const headers = new Headers(res.headers);
  headers.delete("ETag"); // it's the ETag of the file, not of what's sent
  headers.delete("Content-Length");
  headers.set("Cache-Control", "no-cache");
  const name = appName(env);
  return new Response(JSON.stringify({ ...((await res.json()) as object), name, short_name: name }), { headers });
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  let m: RegExpMatchArray | null;

  // For something outside Cloudflare to check that TeamChat itself is working (see health.ts).
  if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
    const h = await health(env);
    return Response.json(h, { status: h.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
  }

  // ---------- Auth ----------
  if (path === "/api/auth/config" && method === "GET") {
    const any = await env.DB.prepare(`SELECT 1 FROM users LIMIT 1`).first();
    // "first-user": nobody has signed up yet, so the first account becomes the owner. Otherwise an invite is needed.
    // With SETUP_TOKEN set, the first account needs that code as its invite, so this reports "invite" either way
    // and doesn't tell anyone that the server is still unclaimed.
    return json({ signup: any || env.SETUP_TOKEN ? "invite" : "first-user" });
  }

  if (path === "/api/auth/signup" && method === "POST") {
    await limit(env, `signup:ip:${clientIp(req)}`, 30, 3600_000, "Too many sign-up attempts. Try again in an hour.");
    const { email, name, password, invite } = await body<{ email: string; name: string; password: string; invite?: string }>(req);
    const cleanEmail = (email ?? "").trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) throw new HttpError(400, "Enter a valid email");
    if ((password ?? "").length < 8) throw new HttpError(400, "Password must be at least 8 characters");
    const displayName = cleanName(name);
    const id = crypto.randomUUID();
    const hash = await hashPassword(password);
    const now = Date.now();

    // The very first account (empty database) becomes the owner of the default workspace.
    // The INSERT ... WHERE NOT EXISTS makes this race-free: only one request can be first.
    // If SETUP_TOKEN is set, only someone who has it can be first.
    const mayBeFirst = !env.SETUP_TOKEN || (await isSetupToken(env, invite));
    const first = mayBeFirst && await env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
    )
      .bind(id, cleanEmail, displayName, hash, now)
      .run();
    if (first && first.meta.changes) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE workspaces SET created_by = ? WHERE id = ?`).bind(id, DEFAULT_WORKSPACE),
        env.DB.prepare(`INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).bind(
          DEFAULT_WORKSPACE,
          id,
          now,
        ),
        env.DB.prepare(`INSERT OR IGNORE INTO memberships (channel_id, user_id, joined_at) VALUES ('general', ?, ?)`).bind(id, now),
      ]);
      return sessionResponse(env, req, { id, name: displayName, email: cleanEmail });
    }

    // Everyone else needs an invite link from a workspace admin.
    if (!invite) throw new HttpError(403, "Sign-up is invite-only. Ask a workspace admin for an invite link.");
    const inv = await consumeInvite(env, invite);
    if (!inv) throw new HttpError(403, "This invite link is invalid, expired or already used. Ask for a new one.");
    try {
      await env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(id, cleanEmail, displayName, hash, now)
        .run();
    } catch {
      await refundInvite(env, inv.id);
      throw new HttpError(409, "An account with that email already exists. Sign in, then open the invite link again.");
    }
    await joinWorkspace(env, inv.workspace_id, id, inv.role);
    return sessionResponse(env, req, { id, name: displayName, email: cleanEmail });
  }

  if (path === "/api/auth/login" && method === "POST") {
    const { email, password, code } = await body<{ email: string; password: string; code?: string }>(req);
    const cleanEmail = (email ?? "").trim().toLowerCase();
    const tooMany = "Too many sign-in attempts. Wait 15 minutes and try again.";
    const ip = clientIp(req);
    await limit(env, `login:ip:${ip}`, 30, 15 * 60_000, tooMany);
    // Only wrong passwords count towards an account's limits, per address and in total. Someone
    // guessing from one place is stopped quickly, without letting a stranger lock you out by
    // typing wrong passwords for your email from their own computer.
    const failKeys = [
      { key: `login:fail:${cleanEmail}:${ip}`, max: 10, window: 15 * 60_000 },
      { key: `login:fail:${cleanEmail}`, max: 100, window: 3600_000 },
    ];
    for (const f of failKeys) if (await isLimited(env, f.key, f.max, f.window)) throw new HttpError(429, tooMany);
    const user = await env.DB.prepare(`SELECT id, name, email, password_hash FROM users WHERE email = ?`)
      .bind(cleanEmail)
      .first<{ id: string; name: string; email: string; password_hash: string }>();
    // Check a password even for unknown emails, so the response time doesn't tell which emails have accounts.
    const ok = await verifyPassword(password ?? "", user?.password_hash ?? (await dummyPasswordHash()));
    if (!user || !ok) {
      for (const f of failKeys) await hit(env, f.key, f.max, f.window);
      throw new HttpError(401, "Wrong email or password");
    }
    const account = { id: user.id, name: user.name, email: user.email };
    if (!(await twoStepStatus(env, user.id)).enabled) return sessionResponse(env, req, account);
    // Only someone who knows the password gets this far, so asking for the code tells nobody else anything.
    if (typeof code !== "string" || !code.trim()) {
      return json({ error: "This account uses two-step sign-in. Sign in with the web app, which asks for the code.", twoStep: true }, 401);
    }
    const used = await tryTwoStepCode(env, user.id, code);
    if (!used) return json({ error: "That code is wrong or was already used. Wait for the next one and try again.", twoStep: true }, 401);
    return sessionResponse(env, req, account, used === "recovery" ? { recoveryCodesLeft: (await twoStepStatus(env, user.id)).recoveryCodesLeft } : {});
  }

  // One-time reset link from `npm run reset-owner-password` (made with Cloudflare account access).
  if (path === "/api/auth/reset" && method === "POST") {
    const { token, password } = await body<{ token?: string; password?: string }>(req);
    await limit(env, `reset:ip:${clientIp(req)}`, 20, 15 * 60_000, "Too many attempts. Wait 15 minutes and try again.");
    if (typeof password !== "string" || password.length < 8) throw new HttpError(400, "Password must be at least 8 characters");
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new HttpError(400, "This reset link isn't valid");
    const now = Date.now();
    // Claim the link atomically, so it can only ever be used once.
    const claimed = await env.DB.prepare(
      `UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id, clear_two_step`,
    )
      .bind(now, await sha256Hex(token), now)
      .first<{ user_id: string; clear_two_step: number }>();
    if (!claimed) throw new HttpError(400, "This reset link has expired or was already used. Make a new one.");
    const user = await env.DB.prepare(`SELECT id, name, email FROM users WHERE id = ?`).bind(claimed.user_id).first<{ id: string; name: string; email: string }>();
    if (!user) throw new HttpError(400, "That account no longer exists");
    await env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).bind(await hashPassword(password), user.id).run();
    if (claimed.clear_two_step) await disableTwoStep(env, user.id);
    // Everyone who was signed in as this person is signed out, then this browser is signed in.
    await revokeAllSessions(env, user.id);
    await kickSessions(env, user.id, {});
    await env.DB.prepare(`DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?`).bind(user.id, now).run();
    // The link replaces a forgotten password, not the second step.
    if ((await twoStepStatus(env, user.id)).enabled) return json({ ok: true, twoStep: true });
    return sessionResponse(env, req, user);
  }

  // Lets the sign-up page show which workspace an invite is for.
  // What an invite link is for, before you accept it. The code goes in the body, not the URL, so it
  // doesn't end up in request logs (the setup token is looked up here too).
  if (path === "/api/invites/lookup" && method === "POST") {
    await limit(env, `invite-lookup:ip:${clientIp(req)}`, 60, 15 * 60_000, "Too many requests. Try again later.");
    const { code } = await body<{ code: string }>(req);
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(code)) throw new HttpError(404, "This invite link is invalid, expired or already used");
    const inv = await env.DB.prepare(
      `SELECT w.name AS workspace, i.role, i.expires_at AS expiresAt FROM invites i JOIN workspaces w ON w.id = i.workspace_id
       WHERE i.token_hash = ? AND i.revoked_at IS NULL AND i.expires_at > ? AND i.uses < i.max_uses`,
    )
      .bind(await sha256Hex(code), Date.now())
      .first();
    if (!inv) {
      // The setup link (#invite=SETUP_TOKEN) works until the first account exists.
      if ((await isSetupToken(env, code)) && !(await env.DB.prepare(`SELECT 1 FROM users LIMIT 1`).first())) {
        const ws = await env.DB.prepare(`SELECT name FROM workspaces WHERE id = ?`).bind(DEFAULT_WORKSPACE).first<{ name: string }>();
        return json({ invite: { workspace: ws?.name ?? "TeamChat", role: "owner", expiresAt: null } });
      }
      throw new HttpError(404, "This invite link is invalid, expired or already used");
    }
    return json({ invite: inv });
  }

  // ---------- Incoming webhooks (authenticated by the secret in the URL) ----------
  if ((m = path.match(/^\/api\/hooks\/([A-Za-z0-9_-]{20,})$/))) {
    if (method !== "POST") throw new HttpError(405, "Send alerts with POST");
    const hook = await env.DB.prepare(`SELECT id, channel_id, name, type FROM webhooks WHERE token_hash = ?`)
      .bind(await sha256Hex(m[1]))
      .first<{ id: string; channel_id: string; name: string; type: "server" | "browser" }>();
    if (!hook) throw new HttpError(404, "Unknown webhook");
    const browser = hook.type === "browser";
    const perMinute = browser ? BROWSER_ALERTS_PER_MINUTE : 120;
    await limit(env, `hook:${hook.id}`, perMinute, 60_000, `Too many alerts from this webhook (${perMinute} per minute max)`);
    const raw = await readCapped(req, MAX_WEBHOOK_BODY);
    let parsed: ReturnType<typeof parseAlertPayload>;
    try {
      parsed = parseAlertPayload(req.headers.get("Content-Type") ?? "", raw, req.headers);
    } catch (err) {
      if (err instanceof InvalidAlertJson) throw new HttpError(400, err.message);
      throw err;
    }
    if (parsed.ignore) return json({ ok: true, ignored: parsed.ignore });
    if (!parsed.title && !parsed.text) throw new HttpError(400, "Empty alert");
    if (browser && parsed.severity === "resolved") return json({ ok: true, ignored: "browser webhooks can't resolve incidents" });
    if (browser && parsed.severity === "critical") parsed.severity = "warning";
    await postAlert(
      env,
      hook.channel_id,
      { id: `hook:${hook.id}`, name: hook.name },
      { severity: parsed.severity, title: parsed.title || hook.name, source: hook.name, key: parsed.key ?? null },
      parsed.text,
      {
        payload: raw,
        evidence: { webhook: hook.name, contentType: req.headers.get("Content-Type") ?? null, sentryResource: req.headers.get("Sentry-Hook-Resource") ?? undefined },
        beforeNew: browser
          ? () => limit(env, `hook-new:${hook.id}`, BROWSER_NEW_PER_HOUR, 3600_000, `This browser webhook can open ${BROWSER_NEW_PER_HOUR} new incidents an hour`)
          : undefined,
      },
    );
    await env.DB.prepare(`UPDATE webhooks SET last_used = ? WHERE id = ?`).bind(Date.now(), hook.id).run();
    return json({ ok: true, severity: parsed.severity });
  }

  // ---------- Heartbeat pings (authenticated by the secret in the URL) ----------
  // GET, HEAD or POST all work, so `curl <url>` from a cron line is enough.
  if ((m = path.match(/^\/api\/beat\/([A-Za-z0-9_-]{20,})(\/fail)?$/))) {
    // Each /fail is a critical alert with reminders, so limit them like webhook posts.
    if (m[2]) await limit(env, `beat-fail:${await sha256Hex(m[1])}`, 120, 60_000, "Too many failure reports (120 per minute max)");
    const raw = method === "POST" ? await readCapped(req, MAX_WEBHOOK_BODY) : "";
    const known = await recordPing(env, m[1], !!m[2], raw);
    if (!known) throw new HttpError(404, "Unknown heartbeat");
    return method === "HEAD" ? new Response(null) : json({ ok: true });
  }

  // ---------- WebSocket (browsers can't set headers on a WebSocket, so it uses a one-minute ticket) ----------
  if ((m = path.match(/^\/api\/channels\/([^/]+)\/ws$/))) {
    let me: SessionUser | null = null;
    const ticket = url.searchParams.get("ticket");
    if (ticket) {
      const t = await verifyValue<{ t: string; sid: string; ch: string; exp: number }>(ticket, env.JWT_SECRET);
      if (t?.t === "ws" && t.ch === m[1]) me = await sessionById(env, t.sid);
    } else {
      const token = bearerToken(req);
      me = token ? await authenticate(env, token) : null;
    }
    if (!me) throw new HttpError(401, "Not signed in");
    const ch = await requireMember(env, m[1], me.sub);
    return toChannel(env, ch, me, "/ws", { headers: req.headers });
  }

  // ---------- Files: a signed two-minute link (for downloads and <img> tags), or the session header ----------
  if ((m = path.match(/^\/api\/files\/(.+)$/)) && method === "GET") {
    const key = decodeURIComponent(m[1]);
    const sig = url.searchParams.get("sig");
    if (sig) {
      const link = await verifyValue<{ t: string; key: string; sid?: string; exp: number }>(sig, env.JWT_SECRET);
      if (link?.t !== "file" || link.key !== key || !link.sid) throw new HttpError(403, "This file link has expired");
      const owner = await sessionById(env, link.sid);
      if (!owner) throw new HttpError(403, "This file link has expired");
      await requireMember(env, key.split("/")[0], owner.sub); // still in the channel
    } else {
      const me = await requireUser(req, env);
      await requireMember(env, key.split("/")[0], me.sub); // files are scoped to their channel
    }
    const obj = await env.FILES.get(key);
    if (!obj) throw new HttpError(404, "File not found");
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    // Files are served from the app's own origin, so a member could upload HTML or SVG with a script in it.
    // Only common image formats and plain text open in the browser; everything else downloads. The CSP
    // sandbox stops scripts in any file that is opened anyway.
    const type = (obj.httpMetadata?.contentType ?? "").toLowerCase();
    const inline = INLINE_FILE_TYPES.test(type);
    if (!inline) headers.set("Content-Type", "application/octet-stream");
    else if (type.startsWith("text/plain")) headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    headers.set("Cache-Control", "private, max-age=300");
    headers.set("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${key.split("/").pop()}"`);
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(obj.body, { headers });
  }

  // ---------- Acknowledge from a notification (web push, ntfy, Telegram): the signed link is the credential ----------
  if (path === "/api/push/ack") return pushAck(req, env, url, method);

  // ---------- Endpoints for API tokens (agents and scripts). Sessions can't use these. ----------
  if (path.startsWith("/api/v1/")) return routeV1(req, env, path, method);

  // Everything below requires a signed-in user.
  const me = await requireUser(req, env);

  if (path === "/api/auth/logout" && method === "POST") {
    await revokeSession(env, me.sub, me.sid);
    await kickSessions(env, me.sub, { session: me.sid });
    return json({ ok: true });
  }

  if (path === "/api/auth/password" && method === "POST") {
    const { current, password } = await body<{ current: string; password: string }>(req);
    await limit(env, `password-change:${me.sub}`, 10, 3600_000, "Too many attempts. Try again in an hour.");
    if (typeof password !== "string" || password.length < 8) throw new HttpError(400, "Password must be at least 8 characters");
    await requirePassword(env, me.sub, current);
    await env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).bind(await hashPassword(password), me.sub).run();
    // Whoever knew the old password is signed out everywhere else.
    const revoked = await revokeAllSessions(env, me.sub, me.sid);
    await kickSessions(env, me.sub, { keepSession: me.sid });
    return json({ ok: true, revoked });
  }

  // ---------- Two-step sign-in (each person decides for their own account) ----------
  if (path === "/api/auth/two-step" && method === "GET") return json(await twoStepStatus(env, me.sub));

  // Turning it on or off needs the password, so someone at your unlocked screen can't do it.
  if (path === "/api/auth/two-step/setup" && method === "POST") {
    await limit(env, `password-change:${me.sub}`, 10, 3600_000, "Too many attempts. Try again in an hour.");
    const { password } = await body<{ password: string }>(req);
    await requirePassword(env, me.sub, password);
    const secret = await startTwoStep(env, me.sub);
    if (!secret) throw new HttpError(409, "Two-step sign-in is already on");
    const user = await env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(me.sub).first<{ email: string }>();
    return json({ secret, uri: otpauthUri(secret, appName(env), user?.email ?? me.name) });
  }

  if (path === "/api/auth/two-step/enable" && method === "POST") {
    const { code } = await body<{ code: string }>(req);
    await limit(env, `two-step:${me.sub}`, 20, 3600_000, TWO_STEP_ATTEMPTS);
    const recoveryCodes = await enableTwoStep(env, me.sub, code);
    if (!recoveryCodes) throw new HttpError(400, "That code is wrong. Check that your phone's clock is right, and use the newest code.");
    return json({ recoveryCodes });
  }

  if (path === "/api/auth/two-step/disable" && method === "POST") {
    await limit(env, `password-change:${me.sub}`, 10, 3600_000, "Too many attempts. Try again in an hour.");
    const { password, code } = await body<{ password: string; code: string }>(req);
    await requirePassword(env, me.sub, password);
    if (!(await tryTwoStepCode(env, me.sub, code))) throw new HttpError(400, "That code is wrong or was already used");
    await disableTwoStep(env, me.sub);
    return json({ ok: true });
  }

  if (path === "/api/auth/sessions" && method === "GET") {
    const sessions = (await listSessions(env, me.sub)).map((s) => ({ ...s, current: s.id === me.sid }));
    return json({ sessions });
  }

  if (path === "/api/auth/sessions/revoke-others" && method === "POST") {
    const revoked = await revokeAllSessions(env, me.sub, me.sid);
    await kickSessions(env, me.sub, { keepSession: me.sid });
    return json({ ok: true, revoked });
  }

  if ((m = path.match(/^\/api\/auth\/sessions\/([^/]+)$/)) && method === "DELETE") {
    if (!(await revokeSession(env, me.sub, m[1]))) throw new HttpError(404, "Session not found");
    await kickSessions(env, me.sub, { session: m[1] });
    return json({ ok: true });
  }

  if (path === "/api/me" && method === "GET") {
    const { results: workspaces } = await env.DB.prepare(
      `SELECT w.id, w.name, wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = ? ORDER BY wm.joined_at`,
    )
      .bind(me.sub)
      .all();
    return json({ user: { id: me.sub, name: me.name }, workspaces });
  }

  // ---------- Workspaces ----------
  if (path === "/api/workspaces" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT w.id, w.name, wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = ? ORDER BY wm.joined_at`,
    )
      .bind(me.sub)
      .all();
    return json({ workspaces: results, canCreateWorkspaces: workspaceCreationAllowed(env) });
  }

  if (path === "/api/workspaces" && method === "POST") {
    if (!workspaceCreationAllowed(env)) throw new HttpError(403, "Creating workspaces is turned off on this server");
    await limit(env, `ws-create:${me.sub}`, 5, 86400_000, "You can create 5 workspaces a day");
    // Monitors and heartbeats are capped per workspace, so cap how many workspaces one person owns too.
    const owned = await env.DB.prepare(`SELECT COUNT(*) AS n FROM workspaces WHERE created_by = ?`).bind(me.sub).first<{ n: number }>();
    if ((owned?.n ?? 0) >= MAX_WORKSPACES_PER_USER) throw new HttpError(403, `You can create up to ${MAX_WORKSPACES_PER_USER} workspaces`);
    const { name } = await body<{ name: string }>(req);
    const wsName = cleanWorkspaceName(name);
    const id = crypto.randomUUID();
    const general = crypto.randomUUID();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO workspaces (id, name, general_channel_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)`).bind(
        id,
        wsName,
        general,
        me.sub,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO channels (id, name, kind, workspace_id, created_by, created_at) VALUES (?, 'general', 'public', ?, ?, ?)`,
      ).bind(general, id, me.sub, now),
      env.DB.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).bind(
        id,
        me.sub,
        now,
      ),
      env.DB.prepare(`INSERT INTO memberships (channel_id, user_id, joined_at) VALUES (?, ?, ?)`).bind(general, me.sub, now),
    ]);
    return json({ workspace: { id, name: wsName, role: "owner" }, generalChannelId: general }, 201);
  }

  if ((m = path.match(/^\/api\/workspaces\/([^/]+)$/)) && method === "POST") {
    const ws = await requireWorkspace(env, m[1], me.sub, "admin");
    const { name } = await body<{ name: string }>(req);
    const wsName = cleanWorkspaceName(name);
    await env.DB.prepare(`UPDATE workspaces SET name = ? WHERE id = ?`).bind(wsName, ws.id).run();
    return json({ ok: true, name: wsName });
  }

  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/members$/)) && method === "GET") {
    const ws = await requireWorkspace(env, m[1], me.sub);
    const { results } = await env.DB.prepare(
      // Everyone in a workspace can see each other's email (as in most team chat apps).
      `SELECT u.id, u.name, u.email, wm.role, wm.joined_at AS joinedAt
       FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ? ORDER BY u.name`,
    )
      .bind(ws.id)
      .all();
    return json({ members: results, role: ws.role });
  }

  // One person's profile, shown when you click their avatar. Like the member list, it includes the
  // email: everyone in a workspace can see each other's.
  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/members\/([^/]+)$/)) && method === "GET") {
    const ws = await requireWorkspace(env, m[1], me.sub);
    const target = await env.DB.prepare(
      `SELECT u.id, u.name, u.email, wm.role, wm.joined_at AS joinedAt
       FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ? AND u.id = ?`,
    )
      .bind(ws.id, m[2])
      .first<{ id: string; name: string; email: string; role: Role; joinedAt: number }>();
    if (!target) throw new HttpError(404, "That person isn't in this workspace");
    return json({ profile: target });
  }

  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/members\/([^/]+)$/)) && (method === "POST" || method === "DELETE")) {
    const ws = await requireWorkspace(env, m[1], me.sub);
    const targetId = m[2];
    const target = await env.DB.prepare(`SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?`)
      .bind(ws.id, targetId)
      .first<{ role: Role }>();
    if (!target) throw new HttpError(404, "Not a member of this workspace");
    const owners = async () =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ? AND role = 'owner'`)
        .bind(ws.id)
        .first<{ n: number }>())!.n;

    if (method === "POST") {
      const { role } = await body<{ role: Role }>(req);
      if (!(role in RANK)) throw new HttpError(400, "role must be owner, admin or member");
      if (!isAdmin(ws.role)) throw new HttpError(403, "Only workspace admins can change roles");
      if ((target.role === "owner" || role === "owner" || target.role === "admin" || role === "admin") && ws.role !== "owner") {
        throw new HttpError(403, "Only owners can add or remove admins and owners");
      }
      if (target.role === "owner" && role !== "owner" && (await owners()) <= 1) {
        throw new HttpError(400, LAST_OWNER);
      }
      // The owner count is checked again inside the UPDATE: two owners demoting each other at the
      // same moment would otherwise both pass the check above and leave the workspace with none.
      const r = await env.DB.prepare(
        `UPDATE workspace_members SET role = ?1 WHERE workspace_id = ?2 AND user_id = ?3
           AND (role != 'owner' OR ?1 = 'owner'
                OR (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ?2 AND role = 'owner') > 1)`,
      )
        .bind(role, ws.id, targetId)
        .run();
      if (!r.meta.changes) throw new HttpError(400, LAST_OWNER);
      return json({ ok: true, role });
    }

    // DELETE: remove someone (admins), or leave (anyone).
    const self = targetId === me.sub;
    if (!self) {
      if (!isAdmin(ws.role)) throw new HttpError(403, "Only workspace admins can remove people");
      if (target.role !== "member" && ws.role !== "owner") throw new HttpError(403, "Only owners can remove admins and owners");
    }
    if (target.role === "owner" && (await owners()) <= 1) {
      throw new HttpError(400, LAST_OWNER);
    }
    const { results: chans } = await env.DB.prepare(
      `SELECT m.channel_id AS id FROM memberships m JOIN channels c ON c.id = m.channel_id
       WHERE m.user_id = ? AND c.workspace_id = ?`,
    )
      .bind(targetId, ws.id)
      .all<{ id: string }>();
    // As above, the last-owner rule is enforced inside the DELETE itself; channel memberships go only
    // if the person really left.
    const [removed] = await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2
           AND (role != 'owner' OR (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ?1 AND role = 'owner') > 1)`,
      ).bind(ws.id, targetId),
      env.DB.prepare(
        `DELETE FROM memberships WHERE user_id = ?1 AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?2)
           AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ?2 AND user_id = ?1)`,
      ).bind(targetId, ws.id),
    ]);
    if (!removed.meta.changes) throw new HttpError(400, LAST_OWNER);
    await kickFromChannels(env, targetId, chans.map((c) => c.id));
    // Someone who is no longer in any workspace has nothing left to sign in to.
    const left = await env.DB.prepare(`SELECT 1 FROM workspace_members WHERE user_id = ? LIMIT 1`).bind(targetId).first();
    if (!left) await revokeAllSessions(env, targetId);
    return json({ ok: true });
  }

  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/invites$/))) {
    const ws = await requireWorkspace(env, m[1], me.sub, "admin");
    if (method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT i.id, i.role, i.uses, i.max_uses AS maxUses, i.expires_at AS expiresAt, i.created_at AS createdAt, u.name AS createdBy
         FROM invites i LEFT JOIN users u ON u.id = i.created_by
         WHERE i.workspace_id = ? AND i.revoked_at IS NULL AND i.expires_at > ? AND i.uses < i.max_uses
         ORDER BY i.created_at DESC`,
      )
        .bind(ws.id, Date.now())
        .all();
      return json({ invites: results });
    }
    if (method === "POST") {
      await limit(env, `invite-create:${me.sub}`, 50, 86400_000, "You can create 50 invite links a day");
      const input = await body<{ role?: "admin" | "member"; maxUses?: number; expiresInDays?: number }>(req);
      const role = input.role ?? "member";
      if (role !== "admin" && role !== "member") throw new HttpError(400, "role must be admin or member");
      if (role === "admin" && ws.role !== "owner") throw new HttpError(403, "Only owners can invite admins");
      const maxUses = Math.round(Number(input.maxUses ?? 1));
      const days = Number(input.expiresInDays ?? 7);
      if (!(maxUses >= 1 && maxUses <= 100)) throw new HttpError(400, "An invite can be used 1 to 100 times");
      if (!(days > 0 && days <= 30)) throw new HttpError(400, "An invite can last up to 30 days");
      const id = crypto.randomUUID();
      const code = newToken();
      const now = Date.now();
      const expiresAt = now + Math.round(days * 86400_000);
      await env.DB.prepare(
        `INSERT INTO invites (id, token_hash, workspace_id, role, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, await sha256Hex(code), ws.id, role, me.sub, now, expiresAt, maxUses)
        .run();
      // The link is shown once; only the code's hash is stored. It's in the #fragment, which browsers never send to servers.
      return json({ invite: { id, role, maxUses, uses: 0, expiresAt }, code, url: `${url.origin}/#invite=${code}` }, 201);
    }
  }

  if ((m = path.match(/^\/api\/invites\/([^/]+)$/)) && method === "DELETE") {
    const inv = await env.DB.prepare(`SELECT workspace_id FROM invites WHERE id = ?`).bind(m[1]).first<{ workspace_id: string }>();
    if (!inv) throw new HttpError(404, "Invite not found");
    await requireWorkspace(env, inv.workspace_id, me.sub, "admin");
    await env.DB.prepare(`UPDATE invites SET revoked_at = ? WHERE id = ?`).bind(Date.now(), m[1]).run();
    return json({ ok: true });
  }

  // ---------- Phone alerts: browser web push and ntfy/Telegram routes (each person's own) ----------
  if (path === "/api/push/web/key" && method === "GET") {
    return json({ publicKey: (await vapidKeys(env)).publicKey });
  }
  if (path === "/api/push/web/subscribe" && method === "POST") {
    const input = await body<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>(req);
    const endpoint = typeof input.endpoint === "string" ? input.endpoint : "";
    const problem = endpointProblem(env, endpoint);
    if (problem || endpoint.length > 1000) throw new HttpError(400, problem ?? "That endpoint is too long");
    const p256dh = input.keys?.p256dh ?? "";
    const auth = input.keys?.auth ?? "";
    if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth)) throw new HttpError(400, "Invalid subscription keys");
    await limit(env, `webpush-sub:${me.sub}`, 30, 3600_000, "Too many subscriptions. Try again later.");
    await rememberOrigin(env, url.origin);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO web_push_subscriptions (endpoint, user_id, session_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, session_id = excluded.session_id, p256dh = excluded.p256dh,
           auth = excluded.auth, created_at = excluded.created_at`,
      ).bind(endpoint, me.sub, me.sid, p256dh, auth, Date.now()),
      env.DB.prepare(
        `DELETE FROM web_push_subscriptions WHERE user_id = ?1 AND endpoint NOT IN
           (SELECT endpoint FROM web_push_subscriptions WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ${MAX_WEB_PUSH_PER_USER})`,
      ).bind(me.sub),
    ]);
    return json({ ok: true });
  }
  if (path === "/api/push/web/subscribe" && method === "DELETE") {
    const { endpoint } = await body<{ endpoint?: string }>(req);
    await env.DB.prepare(`DELETE FROM web_push_subscriptions WHERE endpoint = ? AND user_id = ?`).bind(endpoint ?? "", me.sub).run();
    return json({ ok: true });
  }
  if (path === "/api/push/test" && method === "POST") {
    // Sends a test notification to all of this person's browsers and routes.
    await limit(env, `push-test:${me.sub}`, 10, 3600_000, "You can send 10 test notifications an hour");
    await rememberOrigin(env, url.origin);
    const { results: subs } = await env.DB.prepare(`SELECT endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id = ?`)
      .bind(me.sub)
      .all<{ endpoint: string; p256dh: string; auth: string }>();
    const { results: routes } = await env.DB.prepare(`SELECT id, user_id, kind, config, min_severity FROM alert_routes WHERE user_id = ?`)
      .bind(me.sub)
      .all<{ id: string; user_id: string; kind: "ntfy" | "telegram"; config: string; min_severity: "critical" | "warning" }>();
    const title = "Test alert from TeamChat";
    const text = "If this reached your phone, critical alerts will too.";
    const web = await Promise.all(subs.map((s) => sendWebPush(env, s, { title: `🔴 ${title}`, body: text, tag: "test", severity: "critical", url: "/" }, { urgency: "high" })));
    const gone = subs.filter((_, i) => web[i] === "gone").map((s) => s.endpoint);
    if (gone.length) await env.DB.prepare(`DELETE FROM web_push_subscriptions WHERE endpoint IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(gone)).run();
    const routed = await Promise.all(routes.map((r) => sendToRoute(env, r, { severity: "critical", title, body: text, ackUrl: null, openUrl: url.origin })));
    return json({ webPush: { sent: web.filter((r) => r === "ok").length, failed: web.filter((r) => r !== "ok").length }, routes: { sent: routed.filter((r) => r === "ok").length, failed: routed.filter((r) => r !== "ok").length } });
  }
  if (path === "/api/routes" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT id, kind, label, min_severity AS minSeverity, created_at AS createdAt, last_ok AS lastOk, last_error AS lastError
       FROM alert_routes WHERE user_id = ? ORDER BY created_at`,
    )
      .bind(me.sub)
      .all();
    const { results: subs } = await env.DB.prepare(`SELECT endpoint FROM web_push_subscriptions WHERE user_id = ?`).bind(me.sub).all<{ endpoint: string }>();
    return json({ routes: results, webPushEndpoints: subs.map((s) => s.endpoint) });
  }
  if (path === "/api/routes" && method === "POST") {
    const input = await body<Record<string, unknown>>(req);
    await limit(env, `route-create:${me.sub}`, 20, 3600_000, "You can add 20 alert routes an hour");
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM alert_routes WHERE user_id = ?`).bind(me.sub).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_ROUTES_PER_USER) throw new HttpError(403, `You can have up to ${MAX_ROUTES_PER_USER} alert routes`);
    let route;
    try {
      route = validateRoute(env, input.kind, input);
    } catch (err) {
      if (err instanceof RouteError) throw new HttpError(400, err.message);
      throw err;
    }
    const minSeverity = input.minSeverity === "critical" ? "critical" : "warning";
    const id = crypto.randomUUID();
    await rememberOrigin(env, url.origin);
    await env.DB.prepare(`INSERT INTO alert_routes (id, user_id, kind, label, config, min_severity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, me.sub, route.kind, route.label, await sealRouteConfig(env, route.config), minSeverity, Date.now())
      .run();
    return json({ route: { id, kind: route.kind, label: route.label, minSeverity } }, 201);
  }
  if (path === "/api/routes/telegram/chats" && method === "POST") {
    const { botToken } = await body<{ botToken?: string }>(req);
    await limit(env, `tg-chats:${me.sub}`, 20, 3600_000, "Try again in a while");
    try {
      return json({ chats: await telegramChats(env, (botToken ?? "").trim()) });
    } catch (err) {
      if (err instanceof RouteError) throw new HttpError(400, err.message);
      throw err;
    }
  }
  if ((m = path.match(/^\/api\/routes\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.prepare(`DELETE FROM alert_routes WHERE id = ? AND user_id = ?`).bind(m[1], me.sub).run();
    return json({ ok: true });
  }

  // ---------- First-run checklist (workspace admins): what's set up so far ----------
  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/onboarding$/)) && method === "GET") {
    const ws = await requireWorkspace(env, m[1], me.sub, "admin");
    const count = async (sql: string, ...args: unknown[]) =>
      (await env.DB.prepare(sql).bind(...args).first<{ n: number }>())?.n ?? 0;
    const [alertChannel, monitors, heartbeats, webhooks, webPush, routes, devices, tokens, triage] = await Promise.all([
      env.DB.prepare(
        `SELECT c.id, c.name FROM channels c JOIN memberships m ON m.channel_id = c.id AND m.user_id = ?
         WHERE c.workspace_id = ? AND c.notify = 'all' AND c.kind != 'dm' ORDER BY c.created_at LIMIT 1`,
      )
        .bind(me.sub, ws.id)
        .first<{ id: string; name: string }>(),
      count(`SELECT COUNT(*) AS n FROM monitors m JOIN channels c ON c.id = m.channel_id WHERE c.workspace_id = ?`, ws.id),
      count(`SELECT COUNT(*) AS n FROM heartbeats h JOIN channels c ON c.id = h.channel_id WHERE c.workspace_id = ?`, ws.id),
      count(`SELECT COUNT(*) AS n FROM webhooks h JOIN channels c ON c.id = h.channel_id WHERE c.workspace_id = ?`, ws.id),
      count(`SELECT COUNT(*) AS n FROM web_push_subscriptions WHERE user_id = ?`, me.sub),
      count(`SELECT COUNT(*) AS n FROM alert_routes WHERE user_id = ?`, me.sub),
      count(`SELECT COUNT(*) AS n FROM push_tokens WHERE user_id = ?`, me.sub),
      count(`SELECT COUNT(*) AS n FROM api_tokens WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`, ws.id, Date.now()),
      env.DB.prepare(`SELECT triage_provider FROM workspaces WHERE id = ?`).bind(ws.id).first<{ triage_provider: string | null }>(),
    ]);
    return json({
      alertChannel,
      sources: { monitors, heartbeats, webhooks },
      phone: { webPush, routes, appDevices: devices },
      ai: { triage: resolveProvider(env, triage?.triage_provider ?? null), keys: { anthropic: !!env.ANTHROPIC_API_KEY, gemini: !!env.GEMINI_API_KEY } },
      tokens,
    });
  }

  // ---------- AI triage setting (workspace admins) ----------
  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/triage$/))) {
    const ws = await requireWorkspace(env, m[1], me.sub, "admin");
    const options = ["auto", "off", "anthropic", "gemini", "workers-ai"];
    if (method === "POST") {
      const input = await body<{ provider?: string }>(req);
      if (!options.includes(input.provider ?? "")) throw new HttpError(400, "Choose auto, off, anthropic, gemini or workers-ai");
      await env.DB.prepare(`UPDATE workspaces SET triage_provider = ? WHERE id = ?`)
        .bind(input.provider === "auto" ? null : input.provider, ws.id)
        .run();
    } else if (method !== "GET") throw new HttpError(405, "Method not allowed");
    const row = await env.DB.prepare(`SELECT triage_provider FROM workspaces WHERE id = ?`).bind(ws.id).first<{ triage_provider: string | null }>();
    const setting = row?.triage_provider ?? "auto";
    return json({
      provider: setting,
      active: resolveProvider(env, row?.triage_provider ?? null), // which provider will actually run (null = triage off)
      available: { anthropic: !!env.ANTHROPIC_API_KEY, gemini: !!env.GEMINI_API_KEY, "workers-ai": !!env.AI },
    });
  }

  // ---------- API tokens (workspace admins) ----------
  if ((m = path.match(/^\/api\/workspaces\/([^/]+)\/tokens$/))) {
    const ws = await requireWorkspace(env, m[1], me.sub, "admin");
    if (method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT t.id, t.name, t.scopes, t.channel_ids AS channelIds, t.created_at AS createdAt, t.last_used AS lastUsed,
                t.expires_at AS expiresAt, u.name AS createdBy
         FROM api_tokens t LEFT JOIN users u ON u.id = t.created_by
         WHERE t.workspace_id = ? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
         ORDER BY t.created_at DESC`,
      )
        .bind(ws.id, Date.now())
        .all<{ scopes: string; channelIds: string }>();
      return json({
        tokens: results.map((t) => ({ ...t, scopes: t.scopes.split(" "), channelIds: JSON.parse(t.channelIds) as string[] })),
        scopes: SCOPES,
      });
    }
    if (method === "POST") {
      await limit(env, `token-create:${me.sub}`, 20, 3600_000, "You can create 20 API tokens an hour");
      const input = await body<{ name?: string; scopes?: unknown; channelIds?: unknown; expiresInDays?: number | null }>(req);
      const name = (input.name ?? "").trim();
      if (!/^[\p{L}\p{N} _.\-]{1,40}$/u.test(name)) throw new HttpError(400, "Give the token a name: 1-40 letters, numbers, spaces, . _ -");
      const scopes = parseScopes(input.scopes);
      if (!scopes) throw new HttpError(400, `Choose at least one scope: ${SCOPES.join(", ")}`);
      const days = input.expiresInDays == null ? null : Number(input.expiresInDays);
      if (days !== null && !(days > 0 && days <= 3650)) throw new HttpError(400, "Expiry is 1 to 3650 days, or none");
      // A token may only see channels the admin creating it is in (never DMs). By default: their alert channels.
      const { results: mine } = await env.DB.prepare(
        `SELECT c.id, c.notify FROM channels c JOIN memberships m ON m.channel_id = c.id AND m.user_id = ?
         WHERE c.workspace_id = ? AND c.kind != 'dm'`,
      )
        .bind(me.sub, ws.id)
        .all<{ id: string; notify: string }>();
      let channelIds: string[];
      if (input.channelIds === undefined) channelIds = mine.filter((c) => c.notify === "all").map((c) => c.id);
      else {
        if (!Array.isArray(input.channelIds) || input.channelIds.length > 100) throw new HttpError(400, "channelIds must be a list of channel ids");
        const allowed = new Set(mine.map((c) => c.id));
        channelIds = [...new Set(input.channelIds.map(String))];
        if (channelIds.some((id) => !allowed.has(id))) throw new HttpError(403, "A token can only see channels in this workspace that you're in");
      }
      const active = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM api_tokens WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
        .bind(ws.id, Date.now())
        .first<{ n: number }>();
      if ((active?.n ?? 0) >= MAX_TOKENS_PER_WORKSPACE) throw new HttpError(403, `A workspace can have up to ${MAX_TOKENS_PER_WORKSPACE} API tokens`);
      const id = crypto.randomUUID();
      const secret = generateToken();
      const now = Date.now();
      const expiresAt = days === null ? null : now + Math.round(days * 86400_000);
      await env.DB.prepare(
        `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes, channel_ids, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, ws.id, name, await sha256Hex(secret), scopes.join(" "), JSON.stringify(channelIds), me.sub, now, expiresAt)
        .run();
      // Shown once; only the hash is stored.
      return json({ token: { id, name, scopes, channelIds, createdAt: now, expiresAt }, secret }, 201);
    }
  }

  if ((m = path.match(/^\/api\/tokens\/([^/]+)$/)) && method === "DELETE") {
    const t = await env.DB.prepare(`SELECT workspace_id FROM api_tokens WHERE id = ?`).bind(m[1]).first<{ workspace_id: string }>();
    if (!t) throw new HttpError(404, "Token not found");
    await requireWorkspace(env, t.workspace_id, me.sub, "admin");
    // Every request looks the token up, so this takes effect on the very next call.
    await env.DB.prepare(`UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).bind(Date.now(), m[1]).run();
    return json({ ok: true });
  }

  if (path === "/api/invites/accept" && method === "POST") {
    await limit(env, `invite-accept:${me.sub}`, 20, 3600_000, "Too many attempts. Try again in an hour.");
    const { invite } = await body<{ invite: string }>(req);
    const peek = await env.DB.prepare(`SELECT workspace_id FROM invites WHERE token_hash = ?`)
      .bind(await sha256Hex((invite ?? "").trim()))
      .first<{ workspace_id: string }>();
    const already = peek
      ? await env.DB.prepare(`SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?`).bind(peek.workspace_id, me.sub).first()
      : null;
    let workspaceId = peek?.workspace_id;
    if (!already) {
      const inv = await consumeInvite(env, invite);
      if (!inv) throw new HttpError(403, "This invite link is invalid, expired or already used. Ask for a new one.");
      await joinWorkspace(env, inv.workspace_id, me.sub, inv.role);
      workspaceId = inv.workspace_id;
    }
    const ws = await requireWorkspace(env, workspaceId!, me.sub);
    return json({ workspace: { id: ws.id, name: ws.name, role: ws.role }, alreadyMember: !!already });
  }

  // People in a workspace (for DMs and adding to channels). Only people you share the workspace with.
  if (path === "/api/users" && method === "GET") {
    const ws = await pickWorkspace(env, me.sub, url.searchParams.get("workspace"));
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.name FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ? ORDER BY u.name`,
    )
      .bind(ws.id)
      .all();
    return json({ users: results });
  }

  // ---------- Channels ----------
  if (path === "/api/channels" && method === "GET") {
    const ws = await pickWorkspace(env, me.sub, url.searchParams.get("workspace"));
    const { results: mine } = await env.DB.prepare(
      `SELECT c.id, c.kind, c.notify,
              CASE WHEN c.kind = 'dm' THEN
                (SELECT u.name FROM memberships m2 JOIN users u ON u.id = m2.user_id
                 WHERE m2.channel_id = c.id AND m2.user_id != ?1 LIMIT 1)
              ELSE c.name END AS name
       FROM channels c JOIN memberships m ON m.channel_id = c.id AND m.user_id = ?1
       WHERE c.workspace_id = ?2
       ORDER BY c.kind = 'dm', name`,
    )
      .bind(me.sub, ws.id)
      .all();
    const { results: browse } = await env.DB.prepare(
      `SELECT id, name, kind FROM channels WHERE kind = 'public' AND workspace_id = ?
       AND id NOT IN (SELECT channel_id FROM memberships WHERE user_id = ?) ORDER BY name`,
    )
      .bind(ws.id, me.sub)
      .all();
    return json({ channels: mine, browse, workspace: { id: ws.id, name: ws.name, role: ws.role } });
  }

  if (path === "/api/channels" && method === "POST") {
    const { name, kind = "public", workspaceId } = await body<{ name: string; kind?: "public" | "private"; workspaceId?: string }>(req);
    if (kind !== "public" && kind !== "private") throw new HttpError(400, "kind must be public or private");
    const ws = await pickWorkspace(env, me.sub, workspaceId);
    await limit(env, `channel-create:${me.sub}`, 50, 86400_000, "You can create 50 channels a day");
    const id = crypto.randomUUID();
    const clean = cleanChannelName(name);
    await env.DB.prepare(`INSERT INTO channels (id, name, kind, workspace_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, clean, kind, ws.id, me.sub, Date.now())
      .run();
    await addMember(env, id, me.sub);
    return json({ channel: { id, name: clean, kind, workspaceId: ws.id } }, 201);
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)$/)) && method === "GET") {
    const ch = await requireMember(env, m[1], me.sub);
    const row = await env.DB.prepare(
      `SELECT c.id, c.kind, c.notify, c.workspace_id AS workspaceId,
              CASE WHEN c.kind = 'dm' THEN
                (SELECT u.name FROM memberships m2 JOIN users u ON u.id = m2.user_id
                 WHERE m2.channel_id = c.id AND m2.user_id != ?1 LIMIT 1)
              ELSE c.name END AS name
       FROM channels c WHERE c.id = ?2`,
    )
      .bind(me.sub, ch.id)
      .first();
    return json({ channel: row, role: ch.role });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/join$/)) && method === "POST") {
    const ch = await env.DB.prepare(`SELECT id, kind, workspace_id FROM channels WHERE id = ?`)
      .bind(m[1])
      .first<{ id: string; kind: string; workspace_id: string }>();
    if (!ch || ch.kind !== "public") throw new HttpError(404, "Channel not found");
    await requireWorkspace(env, ch.workspace_id, me.sub);
    await addMember(env, ch.id, me.sub);
    return json({ ok: true });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/members$/)) && method === "POST") {
    const ch = await requireMember(env, m[1], me.sub);
    if (ch.kind === "dm") throw new HttpError(400, "Can't add people to a DM");
    const { userId } = await body<{ userId: string }>(req);
    const inWs = await env.DB.prepare(`SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?`)
      .bind(ch.workspace_id, userId)
      .first();
    if (!inWs) throw new HttpError(400, "That person isn't in this workspace. Invite them to the workspace first.");
    await addMember(env, ch.id, userId);
    return json({ ok: true });
  }

  if (path === "/api/dms" && method === "POST") {
    const { userId, workspaceId } = await body<{ userId: string; workspaceId?: string }>(req);
    const ws = await pickWorkspace(env, me.sub, workspaceId);
    const other = await env.DB.prepare(
      `SELECT u.id, u.name FROM users u JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ? WHERE u.id = ?`,
    )
      .bind(ws.id, userId)
      .first<{ id: string; name: string }>();
    if (!other || other.id === me.sub) throw new HttpError(400, "Pick another teammate from this workspace");
    const dmKey = `${ws.id}:${[me.sub, other.id].sort().join(":")}`;
    let ch = await env.DB.prepare(`SELECT id FROM channels WHERE dm_key = ?`).bind(dmKey).first<{ id: string }>();
    if (!ch) {
      ch = { id: crypto.randomUUID() };
      await env.DB.prepare(
        `INSERT INTO channels (id, name, kind, dm_key, workspace_id, created_by, created_at) VALUES (?, 'dm', 'dm', ?, ?, ?, ?)`,
      )
        .bind(ch.id, dmKey, ws.id, me.sub, Date.now())
        .run();
      await addMember(env, ch.id, me.sub);
      await addMember(env, ch.id, other.id);
    }
    return json({ channel: { id: ch.id, name: other.name, kind: "dm", workspaceId: ws.id } });
  }

  // ---------- Messages (proxied to the channel's Durable Object) ----------
  if ((m = path.match(/^\/api\/channels\/([^/]+)\/ws-ticket$/)) && method === "POST") {
    const ch = await requireMember(env, m[1], me.sub);
    const ticket = await signValue({ t: "ws", sid: me.sid, ch: ch.id, exp: Date.now() + WS_TICKET_TTL_MS }, env.JWT_SECRET);
    return json({ ticket });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/messages$/))) {
    const ch = await requireMember(env, m[1], me.sub);
    if (method === "GET") return toChannel(env, ch, me, `/history${url.search}`);
    if (method === "POST") {
      return toChannel(env, ch, me, "/post", { method: "POST", body: await readCapped(req, 32 * 1024) });
    }
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/messages\/([^/]+)\/ack$/)) && method === "POST") {
    // Any member can acknowledge: being on call is the point.
    const ch = await requireMember(env, m[1], me.sub);
    return toChannel(env, ch, me, "/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: m[2] }),
    });
  }

  // ---------- Incidents (any member of the channel: being on call is the point) ----------
  if ((m = path.match(/^\/api\/channels\/([^/]+)\/incidents$/)) && method === "GET") {
    const ch = await requireMember(env, m[1], me.sub);
    return json({ incidents: await listIncidents(env, [ch.id], { status: incidentStatusParam(url.searchParams.get("status")), limit: Number(url.searchParams.get("limit") ?? 50) }) });
  }

  if ((m = path.match(/^\/api\/incidents\/([^/]+)(?:\/(acknowledge|updates|resolve|brief))?$/))) {
    const r = /^[\w-]{1,64}$/.test(m[1]) ? await getIncident(env, m[1]) : null;
    if (!r) throw new HttpError(404, "Incident not found");
    await requireMember(env, r.channel_id, me.sub);
    const actor = { name: me.name, userId: me.sub, isAgent: false };
    try {
      if (!m[2] && method === "GET") return json({ incident: await incidentDetail(env, r) });
      if (m[2] === "brief" && method === "GET") return json({ brief: buildBrief(await incidentDetail(env, r), { mcp: true }) });
      if (m[2] === "acknowledge" && method === "POST") return json(await acknowledgeIncident(env, r, me.name));
      if (m[2] === "updates" && method === "POST") {
        const { text } = await body<{ text?: string }>(req);
        return json({ incident: await postIncidentUpdate(env, r, actor, String(text ?? "")) });
      }
      if (m[2] === "resolve" && method === "POST") {
        const { note } = await body<{ note?: string }>(req);
        return json({ incident: await resolveIncident(env, r, actor, String(note ?? "")) });
      }
    } catch (err) {
      if (err instanceof IncidentError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

  // ---------- Alerting: channel settings, webhooks, uptime monitors (changes need a workspace admin) ----------
  if ((m = path.match(/^\/api\/channels\/([^/]+)\/settings$/)) && method === "POST") {
    const ch = await requireChannelAdmin(env, m[1], me.sub);
    const { notify } = await body<{ notify: "all" | "mentions" }>(req);
    if (notify !== "all" && notify !== "mentions") throw new HttpError(400, "notify must be 'all' or 'mentions'");
    await env.DB.prepare(`UPDATE channels SET notify = ? WHERE id = ?`).bind(notify, ch.id).run();
    return json({ ok: true, notify });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/test-alert$/)) && method === "POST") {
    const ch = await requireChannelAdmin(env, m[1], me.sub);
    await limit(env, `test-alert:${ch.id}`, 10, 3600_000, "Test alerts are limited to 10 an hour per channel");
    await postAlert(
      env,
      ch.id,
      { id: `test:${me.sub}`, name: "Test" },
      { severity: "critical", title: "Test alert", source: "Test" },
      `Sent by ${me.name} from the alerts settings. If your phone showed this, alerting works.`,
    );
    const row = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM push_tokens WHERE user_id IN (SELECT user_id FROM memberships WHERE channel_id = ?1))
            + (SELECT COUNT(*) FROM web_push_subscriptions WHERE user_id IN (SELECT user_id FROM memberships WHERE channel_id = ?1))
            + (SELECT COUNT(*) FROM alert_routes WHERE user_id IN (SELECT user_id FROM memberships WHERE channel_id = ?1)) AS n`,
    )
      .bind(ch.id)
      .first<{ n: number }>();
    return json({ ok: true, devices: row?.n ?? 0 });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/webhooks$/))) {
    if (method === "GET") {
      const ch = await requireMember(env, m[1], me.sub);
      const { results } = await env.DB.prepare(
        `SELECT id, name, type, created_at AS createdAt, last_used AS lastUsed FROM webhooks WHERE channel_id = ? ORDER BY created_at`,
      )
        .bind(ch.id)
        .all();
      return json({ webhooks: results });
    }
    if (method === "POST") {
      const ch = await requireChannelAdmin(env, m[1], me.sub);
      const { name, type = "server" } = await body<{ name: string; type?: string }>(req);
      if (type !== "server" && type !== "browser") throw new HttpError(400, "type must be 'server' or 'browser'");
      const cleanHookName = (name ?? "").trim().slice(0, 60);
      if (!cleanHookName) throw new HttpError(400, "Give the webhook a name, e.g. 'Production API'");
      const id = crypto.randomUUID();
      const token = newToken();
      await env.DB.prepare(
        `INSERT INTO webhooks (id, token_hash, channel_id, name, type, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, await sha256Hex(token), ch.id, cleanHookName, type, me.sub, Date.now())
        .run();
      // The full URL is returned only once; only its hash is stored.
      return json({ webhook: { id, name: cleanHookName, type }, url: `${url.origin}/api/hooks/${token}` }, 201);
    }
  }

  if ((m = path.match(/^\/api\/webhooks\/([^/]+)$/)) && method === "DELETE") {
    const hook = await env.DB.prepare(`SELECT channel_id FROM webhooks WHERE id = ?`).bind(m[1]).first<{ channel_id: string }>();
    if (!hook) throw new HttpError(404, "Webhook not found");
    await requireChannelAdmin(env, hook.channel_id, me.sub);
    await env.DB.prepare(`DELETE FROM webhooks WHERE id = ?`).bind(m[1]).run();
    return json({ ok: true });
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/monitors$/))) {
    if (method === "GET") {
      const ch = await requireMember(env, m[1], me.sub);
      await rememberServerHost(env, url.hostname);
      const { results } = await env.DB.prepare(
        `SELECT id, name, url, keyword, status, last_checked AS lastChecked, last_change AS lastChange,
                last_error AS lastError, last_latency AS lastLatency
         FROM monitors WHERE channel_id = ? ORDER BY name`,
      )
        .bind(ch.id)
        .all();
      return json({ monitors: results });
    }
    if (method === "POST") {
      const ch = await requireChannelAdmin(env, m[1], me.sub);
      await limit(env, `monitor-create:${me.sub}`, 30, 3600_000, "You can add 30 monitors an hour");
      await underWorkspaceCap(env, "monitors", ch.workspace_id, MAX_MONITORS_PER_WORKSPACE, "uptime monitors");
      const input = await body<{ name: string; url: string; keyword?: string }>(req);
      let target: URL;
      try {
        target = new URL((input.url ?? "").trim());
      } catch {
        throw new HttpError(400, "Enter a full URL, e.g. https://example.com/health");
      }
      const problem = monitorUrlProblem(target, url.hostname);
      if (problem) throw new HttpError(400, problem);
      const id = crypto.randomUUID();
      const name = (input.name ?? "").trim().slice(0, 60) || target.host;
      const keyword = (input.keyword ?? "").trim().slice(0, 200) || null;
      await env.DB.prepare(
        `INSERT INTO monitors (id, channel_id, name, url, keyword, created_by, created_at, server_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, ch.id, name, target.toString(), keyword, me.sub, Date.now(), url.hostname)
        .run();
      await rememberServerHost(env, url.hostname);
      // Check once right away so the person sees whether the URL works.
      const first = await checkUrl(target.toString(), keyword, url.hostname);
      return json({ monitor: { id, name, url: target.toString(), keyword }, firstCheck: first }, 201);
    }
  }

  if ((m = path.match(/^\/api\/channels\/([^/]+)\/heartbeats$/))) {
    if (method === "GET") {
      const ch = await requireMember(env, m[1], me.sub);
      const { results } = await env.DB.prepare(
        `SELECT id, name, period_sec AS periodSec, grace_sec AS graceSec, status, last_ping AS lastPing,
                last_change AS lastChange, last_message AS lastMessage, created_at AS createdAt
         FROM heartbeats WHERE channel_id = ? ORDER BY name`,
      )
        .bind(ch.id)
        .all();
      return json({ heartbeats: results });
    }
    if (method === "POST") {
      const ch = await requireChannelAdmin(env, m[1], me.sub);
      await limit(env, `heartbeat-create:${me.sub}`, 30, 3600_000, "You can add 30 heartbeats an hour");
      await underWorkspaceCap(env, "heartbeats", ch.workspace_id, MAX_HEARTBEATS_PER_WORKSPACE, "heartbeats");
      const input = await body<{ name: string; periodSec: number; graceSec: number }>(req);
      const name = (input.name ?? "").trim().slice(0, 60);
      if (!name) throw new HttpError(400, "Give the heartbeat a name, e.g. 'Nightly backup'");
      const periodSec = Math.round(Number(input.periodSec));
      const graceSec = Math.round(Number(input.graceSec ?? 0));
      if (!(periodSec >= 60 && periodSec <= 31 * 86400)) throw new HttpError(400, "Period must be between 1 minute and 31 days");
      if (!(graceSec >= 0 && graceSec <= 7 * 86400)) throw new HttpError(400, "Grace must be between 0 and 7 days");
      const id = crypto.randomUUID();
      const token = newToken();
      await env.DB.prepare(
        `INSERT INTO heartbeats (id, token_hash, channel_id, name, period_sec, grace_sec, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, await sha256Hex(token), ch.id, name, periodSec, graceSec, me.sub, Date.now())
        .run();
      // The ping URL is returned only once; only its hash is stored.
      return json({ heartbeat: { id, name, periodSec, graceSec }, url: `${url.origin}/api/beat/${token}` }, 201);
    }
  }

  if ((m = path.match(/^\/api\/heartbeats\/([^/]+)$/)) && method === "DELETE") {
    const hb = await env.DB.prepare(`SELECT channel_id FROM heartbeats WHERE id = ?`).bind(m[1]).first<{ channel_id: string }>();
    if (!hb) throw new HttpError(404, "Heartbeat not found");
    await requireChannelAdmin(env, hb.channel_id, me.sub);
    await env.DB.prepare(`DELETE FROM heartbeats WHERE id = ?`).bind(m[1]).run();
    return json({ ok: true });
  }

  if ((m = path.match(/^\/api\/monitors\/([^/]+)$/)) && method === "DELETE") {
    const mon = await env.DB.prepare(`SELECT channel_id FROM monitors WHERE id = ?`).bind(m[1]).first<{ channel_id: string }>();
    if (!mon) throw new HttpError(404, "Monitor not found");
    await requireChannelAdmin(env, mon.channel_id, me.sub);
    await env.DB.prepare(`DELETE FROM monitors WHERE id = ?`).bind(m[1]).run();
    return json({ ok: true });
  }

  // ---------- Files (R2) ----------
  if ((m = path.match(/^\/api\/channels\/([^/]+)\/files$/)) && method === "POST") {
    const ch = await requireMember(env, m[1], me.sub);
    await limit(env, `upload:${me.sub}`, 100, 3600_000, "Upload limit reached (100 files an hour)");
    const form = await req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") throw new HttpError(400, "Send the file as multipart field 'file'");
    if (file.size > MAX_UPLOAD_BYTES) throw new HttpError(413, "Files are limited to 25 MB");
    const safeName = file.name.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
    const key = `${ch.id}/${crypto.randomUUID()}/${safeName}`;
    await env.FILES.put(key, file.stream(), {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
      customMetadata: { uploadedBy: me.sub },
    });
    const attachment: Attachment = {
      key,
      name: safeName,
      size: file.size,
      contentType: file.type || "application/octet-stream",
    };
    return json({ attachment }, 201);
  }

  // A two-minute link to one file, tied to this session, for opening it in a browser or an image tag (no session in the URL).
  if (path === "/api/files/link" && method === "POST") {
    const { key } = await body<{ key: string }>(req);
    if (typeof key !== "string" || !key.includes("/")) throw new HttpError(400, "Missing file key");
    await requireMember(env, key.split("/")[0], me.sub);
    // Tied to this session: the link stops working when the session is signed out.
    const sig = await signValue({ t: "file", key, sid: me.sid, exp: Date.now() + FILE_LINK_TTL_MS }, env.JWT_SECRET);
    return json({ url: `${url.origin}/api/files/${fileKeyPath(key)}?sig=${encodeURIComponent(sig)}` });
  }

  // ---------- Push notifications ----------
  if (path === "/api/push/register" && method === "POST") {
    const { token, platform } = await body<{ token: string; platform?: string }>(req);
    if (typeof token !== "string" || token.length > 200 || !/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) {
      throw new HttpError(400, "Invalid Expo push token");
    }
    await limit(env, `push-register:${me.sub}`, 30, 3600_000, "Too many push registrations. Try again later.");
    const now = Date.now();
    // A device that's still signed in to another account keeps its pushes: someone who learns a
    // device's token can't redirect its alerts to themselves.
    const existing = await env.DB.prepare(
      `SELECT p.user_id, (s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > ?) AS live
       FROM push_tokens p LEFT JOIN sessions s ON s.id = p.session_id WHERE p.token = ?`,
    )
      .bind(now, token)
      .first<{ user_id: string; live: number }>();
    if (existing && existing.user_id !== me.sub && existing.live) {
      throw new HttpError(409, "This device is registered to another account that is still signed in");
    }
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO push_tokens (token, user_id, platform, updated_at, session_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform,
           updated_at = excluded.updated_at, session_id = excluded.session_id`,
      ).bind(token, me.sub, typeof platform === "string" ? platform.slice(0, 20) : null, now, me.sid),
      // Keep each person's 10 most recent devices.
      env.DB.prepare(
        `DELETE FROM push_tokens WHERE user_id = ?1 AND token NOT IN
           (SELECT token FROM push_tokens WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT ${MAX_PUSH_TOKENS_PER_USER})`,
      ).bind(me.sub),
    ]);
    return json({ ok: true });
  }

  if (path === "/api/push/register" && method === "DELETE") {
    const { token } = await body<{ token: string }>(req);
    await env.DB.prepare(`DELETE FROM push_tokens WHERE token = ? AND user_id = ?`).bind(token, me.sub).run();
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found");
}

function incidentStatusParam(v: string | null): "open" | "resolved" | "all" {
  return v === "resolved" || v === "all" ? v : "open";
}

/** Calls with an API token: a token reaches these and nothing else. */
const ACK_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function ackPage(title: string, text: string, form?: string, status = 200): Response {
  const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1rem;color:#1d1c1d}
button{font:inherit;padding:.7rem 1.4rem;border:0;border-radius:8px;background:#e01e5a;color:#fff;cursor:pointer}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(text)}</p>${form ?? ""}</body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": ACK_PAGE_CSP, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" },
  });
}

/**
 * Acknowledge links in web push, ntfy and Telegram notifications. GET shows a page with a button
 * (link previews and prefetchers mustn't acknowledge anything); POST acknowledges. The signed token
 * names the alert and the person, expires after a day, and still requires that person to be in the
 * channel and its workspace.
 */
async function pushAck(req: Request, env: Env, url: URL, method: string): Promise<Response> {
  const type = req.headers.get("Content-Type") ?? "";
  const fromForm = method === "POST" && type.includes("application/x-www-form-urlencoded");
  let token = url.searchParams.get("t") ?? "";
  if (method === "POST" && !token) {
    if (fromForm) token = String((await req.formData()).get("t") ?? "");
    else token = (await body<{ t?: string }>(req)).t ?? "";
  }
  const html = method === "GET" || fromForm;
  if (method !== "GET" && method !== "POST") throw new HttpError(405, "Method not allowed");
  await limit(env, `push-ack:${clientIp(req)}`, 60, 600_000, "Too many requests. Try again in a few minutes.");
  const claims = await verifyAckToken(env, token);
  if (!claims) {
    if (html) return ackPage("Link expired", "This acknowledge link has expired. Open TeamChat to acknowledge the alert.", undefined, 403);
    throw new HttpError(403, "This acknowledge link has expired");
  }
  if (method === "GET") {
    const esc = token.replace(/[^A-Za-z0-9._-]/g, "");
    return ackPage("Acknowledge this alert?", "This stops the reminder pushes and tells the channel you're on it.", `<form method="post" action="/api/push/ack"><input type="hidden" name="t" value="${esc}"><button type="submit">Acknowledge</button></form>`);
  }
  const user = await env.DB.prepare(`SELECT id, name FROM users WHERE id = ?`).bind(claims.u).first<{ id: string; name: string }>();
  const ch = user ? await requireMember(env, claims.c, user.id).catch(() => null) : null;
  if (!user || !ch) {
    if (html) return ackPage("Can't acknowledge", "You're no longer in this channel.", undefined, 403);
    throw new HttpError(403, "You're no longer in this channel");
  }
  const res = await toChannel(env, ch, { sub: user.id, name: user.name, sid: "" } as SessionUser, "/ack", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messageId: claims.m }),
  });
  const data = (await res.json()) as { error?: string; ack?: { by: string }; alreadyAcked?: boolean };
  if (html) {
    if (!res.ok) return ackPage("Can't acknowledge", data.error ?? "Open TeamChat to see this alert.", undefined, res.status);
    return data.alreadyAcked
      ? ackPage("Already acknowledged", `${data.ack?.by ?? "Someone"} is already on it.`)
      : ackPage("Acknowledged", "Reminders have stopped. The channel can see you're on it.");
  }
  return json(data, res.status);
}

async function routeV1(req: Request, env: Env, path: string, method: string): Promise<Response> {
  const auth = async (scope: Scope | null) => {
    try {
      return await requireToken(env, req, scope);
    } catch (err) {
      if (err instanceof TokenError) throw new HttpError(err.status, err.message);
      throw err;
    }
  };
  try {
    let m: RegExpMatchArray | null;
    if (path === "/api/v1/token" && method === "GET") return json(await describeToken(env, await auth(null)));
    if (path === "/api/v1/monitors" && method === "GET") return json(await listMonitors(env, await auth("monitors:read")));
    if (path === "/api/v1/incidents" && method === "GET") {
      const token = await auth("incidents:read");
      const q = new URL(req.url).searchParams;
      return json({ incidents: await tokenIncidents(env, token, incidentStatusParam(q.get("status")), Number(q.get("limit") ?? 50)) });
    }
    if ((m = path.match(/^\/api\/v1\/incidents\/([^/]+)\/brief$/)) && method === "GET") {
      return json({ brief: buildBrief(await tokenIncidentDetail(env, await auth("incidents:read"), m[1]), { mcp: true }) });
    }
    if ((m = path.match(/^\/api\/v1\/incidents\/([^/]+)$/)) && method === "GET") {
      return json({ incident: await tokenIncidentDetail(env, await auth("incidents:read"), m[1]) });
    }
    if ((m = path.match(/^\/api\/v1\/incidents\/([^/]+)\/(acknowledge|updates|resolve)$/)) && method === "POST") {
      const token = await auth("incidents:write");
      if (m[2] === "acknowledge") return json(await tokenAcknowledge(env, token, m[1]));
      const input = await body<{ text?: string; note?: string }>(req);
      if (m[2] === "updates") {
        await limit(env, `incident-update:${token.id}`, 30, 3600_000, "A token can post 30 incident updates an hour");
        return json({ incident: await tokenUpdate(env, token, m[1], String(input.text ?? "")) });
      }
      return json({ incident: await tokenResolve(env, token, m[1], String(input.note ?? input.text ?? "")) });
    }
  } catch (err) {
    if (err instanceof IncidentError) throw new HttpError(err.status, err.message);
    throw err;
  }
  throw new HttpError(404, "Not found");
}

/** Fills in server_host for monitors added before it was stored (a no-op once they all have it). */
async function rememberServerHost(env: Env, host: string): Promise<void> {
  await env.DB.prepare(`UPDATE monitors SET server_host = ? WHERE server_host IS NULL`).bind(host).run();
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/mcp") {
      try {
        return await handleMcp(req, env);
      } catch (err) {
        console.error(err);
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }, { status: 500 });
      }
    }
    if (url.pathname === "/manifest.webmanifest") return manifest(req, env);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

    let res: Response;
    try {
      res = await route(req, env);
    } catch (err) {
      if (err instanceof HttpError) res = json({ error: err.message }, err.status);
      else if (err instanceof AlertDeliveryError) res = json({ error: err.message }, 503);
      else {
        console.error(err);
        res = json({ error: "Internal error" }, 500);
      }
    }
    if (res.status === 101) return res; // WebSocket upgrade: return as-is
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
  },

  async queue(batch: MessageBatch<QueueJob>, env: Env): Promise<void> {
    await handleNotifyBatch(batch, env);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const jobs = { runMonitors, checkHeartbeats, runReminders, cleanupLimits, autoResolveIncidents };
    // Each on its own: one failing must not cut the others short.
    ctx.waitUntil(
      Promise.all(
        Object.entries(jobs).map(([name, job]) =>
          job(env).then(
            () => true,
            (err) => (console.error(`${name} failed`, err), false),
          ),
        ),
        // /api/health reports trouble when no run has gone well for a few minutes.
      ).then((ok) => (ok.every(Boolean) ? recordCronRun(env) : undefined)),
    );
  },
} satisfies ExportedHandler<Env, QueueJob>;
