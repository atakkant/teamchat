import { newToken, sha256Hex } from "./alerts";
import { hit } from "./limits";
import type { Env } from "./types";

/**
 * API tokens let a coding agent or a script reach a few endpoints (/api/v1/*, /mcp) without a person's
 * session. They are deliberately separate from sessions: a token can't call any session endpoint, and
 * a session can't call the token endpoints. Each token belongs to one workspace, sees only the
 * channels chosen when it was created, and stops working as soon as it's revoked, it expires, or the
 * admin who created it is no longer an admin of that workspace.
 */
export const SCOPES = ["incidents:read", "incidents:write", "monitors:read"] as const;
export type Scope = (typeof SCOPES)[number];

export const TOKEN_PREFIX = "tca_";
export const TOKEN_RATE_LIMIT = 60; // requests a minute per token
const TOUCH_EVERY_MS = 5 * 60_000; // last_used is written at most this often

export interface ApiToken {
  id: string;
  name: string;
  workspaceId: string;
  scopes: Scope[];
  channelIds: string[];
  createdBy: string;
}

export class TokenError extends Error {
  constructor(public status: 401 | 403 | 429, message: string) {
    super(message);
  }
}

export function generateToken(): string {
  return `${TOKEN_PREFIX}${newToken()}${newToken()}`;
}

export function parseScopes(raw: unknown): Scope[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const set = new Set<Scope>();
  for (const s of raw) {
    if (!SCOPES.includes(s as Scope)) return null;
    set.add(s as Scope);
  }
  return [...set];
}

/** How a token's actions are shown in channels. */
export function agentIdentity(token: Pick<ApiToken, "id" | "name">): { id: string; name: string } {
  return { id: `agent:${token.id}`, name: `Agent (${token.name})` };
}

interface Row {
  id: string;
  name: string;
  workspace_id: string;
  scopes: string;
  channel_ids: string;
  created_by: string;
  last_used: number | null;
}

/** Checks the request's token and scope. Throws TokenError with the status to send. */
export async function requireToken(env: Env, req: Request, scope: Scope | null, now = Date.now()): Promise<ApiToken> {
  const header = req.headers.get("Authorization") ?? "";
  const raw = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!raw.startsWith(TOKEN_PREFIX)) throw new TokenError(401, "This endpoint needs an API token (Authorization: Bearer tca_…)");
  const row = await env.DB.prepare(
    `SELECT t.id, t.name, t.workspace_id, t.scopes, t.channel_ids, t.created_by, t.last_used
     FROM api_tokens t
     JOIN workspace_members wm ON wm.workspace_id = t.workspace_id AND wm.user_id = t.created_by AND wm.role IN ('owner', 'admin')
     WHERE t.token_hash = ? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)`,
  )
    .bind(await sha256Hex(raw), now)
    .first<Row>();
  if (!row) throw new TokenError(401, "Invalid, expired or revoked API token");
  if (!(await hit(env, `token:${row.id}`, TOKEN_RATE_LIMIT, 60_000, now))) {
    throw new TokenError(429, `API tokens are limited to ${TOKEN_RATE_LIMIT} requests a minute`);
  }
  const token: ApiToken = {
    id: row.id,
    name: row.name,
    workspaceId: row.workspace_id,
    scopes: row.scopes.split(" ").filter(Boolean) as Scope[],
    channelIds: JSON.parse(row.channel_ids) as string[],
    createdBy: row.created_by,
  };
  if (scope && !token.scopes.includes(scope)) throw new TokenError(403, `This token doesn't have the ${scope} scope`);
  if (!row.last_used || now - row.last_used > TOUCH_EVERY_MS) {
    await env.DB.prepare(`UPDATE api_tokens SET last_used = ? WHERE id = ?`).bind(now, row.id).run();
  }
  return token;
}

/**
 * The token's channels that still exist in its workspace and aren't DMs. A channel moved or deleted
 * after the token was created simply drops out.
 */
export async function tokenChannels(env: Env, token: ApiToken): Promise<{ id: string; name: string }[]> {
  if (!token.channelIds.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, name FROM channels WHERE workspace_id = ? AND kind != 'dm' AND id IN (SELECT value FROM json_each(?)) ORDER BY name`,
  )
    .bind(token.workspaceId, JSON.stringify(token.channelIds))
    .all<{ id: string; name: string }>();
  return results;
}
