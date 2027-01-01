import Constants from "expo-constants";

/** Turns what someone typed ("chat.example.com", "https://chat.example.com/") into a base URL. */
export function normalizeServer(input: string): string {
  const s = input.trim().replace(/\/+$/, "");
  if (!s) return "";
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

/** The server this build suggests (TEAMCHAT_SERVER_URL when it was built). People can pick another on the sign-in screen. */
export const DEFAULT_SERVER = normalizeServer((Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? "");

let server = DEFAULT_SERVER;
/** The TeamChat server this app talks to (any self-hosted deployment). */
export const getServer = () => server;
export const setServer = (url: string) => {
  server = normalizeServer(url);
};

/** An invite link already says which server it's for: https://chat.example.com/#invite=CODE */
export function serverFromInvite(link: string): string | null {
  const m = link.trim().match(/^(https?:\/\/[^/#?\s]+)[^#]*#invite=/i);
  return m ? m[1] : null;
}

export interface User {
  id: string;
  name: string;
  email?: string;
}

export type Role = "owner" | "admin" | "member";

export interface Workspace {
  id: string;
  name: string;
  role: Role;
}

export interface Channel {
  id: string;
  name: string;
  kind: "public" | "private" | "dm";
  notify?: "all" | "mentions";
}

export type Severity = "info" | "warning" | "critical" | "resolved";

export interface AlertInfo {
  severity: Severity;
  title: string;
  source: string;
  key?: string | null;
  incidentId?: string | null;
}

export type IncidentStatus = "open" | "acknowledged" | "resolved";

export interface IncidentSummary {
  id: string;
  channelId: string;
  title: string;
  severity: "critical" | "warning";
  status: IncidentStatus;
  alertCount: number;
  messageId: string | null;
  openedAt: number;
  acknowledgedBy: string | null;
  resolvedBy: string | null;
}

export interface AckInfo {
  by: string;
  at: number;
}

export interface Attachment {
  key: string;
  name: string;
  size: number;
  contentType: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  userId: string;
  userName: string;
  text: string;
  attachment: Attachment | null;
  alert?: AlertInfo | null;
  ack?: AckInfo | null;
  createdAt: number;
}

export type ServerFrame =
  | { type: "history"; messages: ChatMessage[] }
  | { type: "message"; message: ChatMessage }
  | { type: "ai_start"; id: string; userId?: string; userName: string; createdAt: number }
  | { type: "ai_delta"; id: string; text: string }
  | { type: "typing"; userId: string; userName: string }
  | { type: "presence"; online: { userId: string; userName: string }[] }
  | { type: "ack"; id: string; ack: AckInfo }
  | { type: "incident"; incident: IncidentSummary }
  | { type: "error"; error: string };

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The password was right, but this account also needs a two-step sign-in code. */
    public twoStep = false,
  ) {
    super(message);
  }
}

/** Called when the server says the session is gone (signed out elsewhere, expired, removed from the team). */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

export async function api<T>(
  path: string,
  token: string | null,
  opts: { method?: string; json?: unknown; body?: FormData } = {},
): Promise<T> {
  if (!server) throw new ApiError(0, "Choose a server first");
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${server}${path}`, {
    method: opts.method ?? (opts.json !== undefined || opts.body ? "POST" : "GET"),
    headers,
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; twoStep?: boolean };
  if (res.status === 401 && token) onUnauthorized?.();
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.twoStep === true);
  return data as T;
}

/**
 * WebSocket URL with a one-minute ticket. The session token itself never goes in a URL,
 * because URLs end up in logs.
 */
export async function socketUrl(channelId: string, token: string): Promise<string> {
  const id = encodeURIComponent(channelId);
  const { ticket } = await api<{ ticket: string }>(`/api/channels/${id}/ws-ticket`, token, { method: "POST" });
  return `${server.replace(/^http/, "ws")}/api/channels/${id}/ws?ticket=${encodeURIComponent(ticket)}`;
}

/** For <Image>: the file URL plus the session header (React Native can send headers for images). */
export function fileSource(key: string, token: string) {
  return {
    uri: `${server}/api/files/${key.split("/").map(encodeURIComponent).join("/")}`,
    headers: { Authorization: `Bearer ${token}` },
  };
}

/** A two-minute link to one file, for opening it in the browser or another app. */
export async function fileLink(key: string, token: string): Promise<string> {
  const { url } = await api<{ url: string }>("/api/files/link", token, { json: { key } });
  return url;
}

/** Marks a critical/warning alert as handled: stops the repeat pushes and shows everyone who is on it. */
export function acknowledgeAlert(token: string, channelId: string, messageId: string) {
  return api<{ ack: AckInfo; alreadyAcked: boolean }>(`/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/ack`, token, {
    method: "POST",
  });
}

/** Accepts a whole invite link (https://…/#invite=CODE) or just the code. */
export function inviteCode(input: string): string {
  return input.trim().match(/([A-Za-z0-9_-]{20,})\s*$/)?.[1] ?? input.trim();
}
