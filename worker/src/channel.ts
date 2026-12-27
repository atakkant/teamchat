import { DurableObject } from "cloudflare:workers";
import { mentionedAgents, streamAIReply, type AIAgent } from "./ai";
import { incidentAcknowledged } from "./incidents";
import { takeAIQuota } from "./limits";
import type { AckInfo, AlertInfo, Attachment, ChatMessage, ClientFrame, Env, NotifyJob, ServerFrame } from "./types";

interface SocketInfo {
  userId: string;
  userName: string;
}

interface ChannelMeta {
  id: string;
  name: string;
  kind: NotifyJob["channelKind"];
  workspaceId: string;
}

/** Sends a message only to the person who caused it (e.g. "AI limit reached"). Not stored. */
type Notify = (text: string) => void;

const HISTORY_ON_CONNECT = 50;
const AI_CONTEXT_MESSAGES = 40;
const MAX_TEXT = 8000;
const MESSAGES_PER_10S = 20;
/** Same pattern notify.ts uses to push to everyone. */
const EVERYONE = /(^|\s)@(channel|here|everyone)\b/;
/** A client frame is a short message plus a file key; anything bigger is refused before parsing. */
const MAX_FRAME_BYTES = 32 * 1024;
/** Matches the keys POST /api/channels/:id/files creates: <channel>/<uuid>/<safe name>. */
const FILE_KEY = /^([^/]+)\/[0-9a-f-]{36}\/([\w.\- ]{1,120})$/;

/**
 * One instance per channel (or DM). Holds every WebSocket for the channel, assigns order,
 * stores the message history in its own SQLite database, and runs the AI teammate.
 * Uses the WebSocket Hibernation API, so idle channels cost nothing while sockets stay open.
 */
interface ActiveStream {
  userId: string;
  userName: string;
  createdAt: number;
  text: string;
}

export class ChannelRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  /** AI replies being streamed right now, so a client that (re)connects mid-reply can catch up. */
  private streams = new Map<string, ActiveStream>();
  /** Recent event times per person, for the flood limits below. In memory: resets when the channel sleeps. */
  private recentEvents = new Map<string, number[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        id         TEXT NOT NULL UNIQUE,
        user_id    TEXT NOT NULL,
        user_name  TEXT NOT NULL,
        text       TEXT NOT NULL,
        attachment TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    // Added with alerting; existing channel databases get the column on first wake-up.
    const cols = this.sql.exec<{ name: string }>(`PRAGMA table_info(messages)`).toArray();
    if (!cols.some((c) => c.name === "alert")) this.sql.exec(`ALTER TABLE messages ADD COLUMN alert TEXT`);
    if (!cols.some((c) => c.name === "ack")) this.sql.exec(`ALTER TABLE messages ADD COLUMN ack TEXT`);
  }

  // ---- HTTP entry points (called only by the Worker, after it has checked auth and membership) ----

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.rememberMeta(req);

    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const info: SocketInfo = {
        userId: req.headers.get("X-User-Id")!,
        userName: req.headers.get("X-User-Name")!,
      };
      const { 0: client, 1: server } = new WebSocketPair();
      // Tagged by user and by session, so signing out a session can close exactly its sockets.
      this.ctx.acceptWebSocket(server, [info.userId, `sid:${req.headers.get("X-Session-Id") ?? ""}`]);
      server.serializeAttachment(info);
      this.send(server, { type: "history", messages: this.recent(HISTORY_ON_CONNECT) });
      for (const [id, s] of this.streams) {
        this.send(server, { type: "ai_start", id, userId: s.userId, userName: s.userName, createdAt: s.createdAt });
        if (s.text) this.send(server, { type: "ai_delta", id, text: s.text });
      }
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/history") {
      const beforeParam = Number(url.searchParams.get("before"));
      const before = url.searchParams.has("before") && Number.isFinite(beforeParam) ? beforeParam : Number.MAX_SAFE_INTEGER;
      const limitParam = Math.floor(Number(url.searchParams.get("limit") ?? 50));
      const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 200) : 50; // LIMIT -1 means "no limit" in SQLite
      return Response.json({ messages: this.recent(limit, before) });
    }

    if (url.pathname === "/post" && req.method === "POST") {
      // Lets clients (or bots/integrations) post over plain HTTP instead of a WebSocket.
      const body = (await req.json()) as { text: string; attachment?: Attachment | null; alert?: AlertInfo | null; id?: string; remind?: boolean };
      const userId = req.headers.get("X-User-Id")!;
      const notices: string[] = [];
      const msg = await this.handleSend(
        { userId, userName: req.headers.get("X-User-Name")! },
        body.text,
        body.attachment ?? null,
        // Only the Worker's own webhook/monitor code can mark a message as an alert.
        userId.startsWith("bot:") ? (body.alert ?? null) : null,
        (text) => notices.push(text),
        { id: userId.startsWith("bot:") && body.alert ? body.id : undefined, remind: body.remind !== false },
      );
      if (msg) return Response.json({ message: msg, notices });
      return notices.length && /too fast|3 times/.test(notices[0])
        ? Response.json({ error: notices[0] }, { status: 429 })
        : Response.json({ error: notices[0] ?? "Empty message" }, { status: 400 });
    }

    if (url.pathname === "/ack" && req.method === "POST") {
      const { messageId } = (await req.json()) as { messageId: string };
      const result = await this.acknowledge(messageId, req.headers.get("X-User-Name")!);
      if ("error" in result) return Response.json(result, { status: result.status });
      return Response.json(result);
    }

    if (url.pathname === "/kick" && req.method === "POST") {
      // Called by the Worker when someone is removed from the workspace (all their sockets), or signs
      // out a session (that session's sockets, or every other one).
      const userId = req.headers.get("X-Kick-User") ?? "";
      const session = req.headers.get("X-Kick-Session");
      const keep = req.headers.get("X-Keep-Session");
      const targets = session ? this.ctx.getWebSockets(`sid:${session}`) : this.ctx.getWebSockets(userId);
      const keepSockets = new Set(keep ? this.ctx.getWebSockets(`sid:${keep}`) : []);
      for (const ws of targets) {
        if (keepSockets.has(ws) || (session && this.ctx.getTags(ws)[0] !== userId)) continue;
        try {
          ws.close(4003, session || keep ? "Signed out" : "Removed from workspace");
        } catch {
          /* already closed */
        }
      }
      this.broadcastPresence();
      return Response.json({ ok: true });
    }

    if (url.pathname === "/incident" && req.method === "POST") {
      // Called by the Worker when an incident changes (repeat, ack, resolve), so open cards update.
      this.broadcast({ type: "incident", incident: await req.json() });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/close-acks" && req.method === "POST") {
      // Called by the Worker when an alert is resolved: marks these alerts as handled.
      const { messageIds, by } = (await req.json()) as { messageIds: string[]; by: string };
      const ack: AckInfo = { by, at: Date.now() };
      for (const id of messageIds) this.setAck(id, ack);
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }

  // ---- WebSocket handlers (Hibernation API) ----

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const info = ws.deserializeAttachment() as SocketInfo;
    let frame: ClientFrame;
    const size = typeof raw === "string" ? raw.length : raw.byteLength;
    if (size > MAX_FRAME_BYTES) return this.send(ws, { type: "error", error: "Message too large" });
    try {
      frame = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return this.send(ws, { type: "error", error: "Invalid JSON" });
    }

    if (frame.type === "typing") {
      if (!this.allow(`typing:${info.userId}`, 1, 1500)) return; // clients send at most one every few seconds
      this.broadcast({ type: "typing", userId: info.userId, userName: info.userName }, ws);
      return;
    }
    if (frame.type === "send") {
      await this.handleSend(info, frame.text, frame.attachment ?? null, null, (text) => this.notice(ws, text));
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "closing");
    } catch {
      /* already closed */
    }
    this.broadcastPresence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
  }

  // ---- Core logic ----

  private async handleSend(
    author: SocketInfo,
    rawText: unknown,
    rawAttachment: unknown,
    alert: AlertInfo | null = null,
    notify: Notify = () => {},
    opts: { id?: string; remind?: boolean } = {},
  ): Promise<ChatMessage | null> {
    const text = (typeof rawText === "string" ? rawText : "").trim().slice(0, MAX_TEXT);
    // People (not bots, which have their own limits) can't flood the channel or keep pinging everyone.
    if (!author.userId.startsWith("bot:")) {
      if (!this.allow(`msg:${author.userId}`, MESSAGES_PER_10S, 10_000)) {
        notify("You're sending messages too fast. Wait a few seconds and try again.");
        return null;
      }
      if (EVERYONE.test(text) && !this.allow(`everyone:${author.userId}`, 3, 10 * 60_000)) {
        notify("@channel, @here and @everyone notify everyone, so they can be used 3 times in 10 minutes. Send it without the mention, or wait a little.");
        return null;
      }
    }
    // The client only says which file; its name, size and type come from the stored object, so a
    // member can't attach a fake or oversized "attachment" (which also crashed the mobile app).
    const attachment = rawAttachment ? await this.resolveAttachment(rawAttachment, author.userId) : null;
    if (rawAttachment && !attachment) notify("That file couldn't be attached. Upload it again.");
    if (!text && !attachment && !alert) return null;
    if (alert && opts.id) return this.postAlertOnce(opts.id, author, text, alert, opts.remind !== false);

    const msg = this.store({
      id: crypto.randomUUID(),
      channelId: this.meta().id,
      userId: author.userId,
      userName: author.userName,
      text,
      attachment,
      alert,
      createdAt: Date.now(),
    });
    this.broadcast({ type: "message", message: msg });
    if (alert && author.userId.startsWith("bot:")) {
      await this.trackAlert(msg, author.userId).catch((err) => console.error("Failed to track alert", err)); // never lose the alert itself
    }
    await this.enqueueNotification(msg).catch((err) => console.error("Failed to enqueue notification", err)); // never fail the chat because of push

    // Bots (webhooks, monitors) never trigger the AI, so a noisy system can't run up AI costs.
    // AI replies are stored directly (not through handleSend), so AIs never trigger each other either.
    if (!author.userId.startsWith("bot:")) {
      // Each reply counts against the asker's and the workspace's AI quota (see limits.ts), so a
      // teammate (or a stolen account) can't run up an unbounded API bill.
      for (const agent of mentionedAgents(text, this.env)) {
        const refusal = await this.checkQuota(author.userId, agent);
        if (refusal) notify(refusal);
        // Don't block this handler: other teammates keep chatting while the AIs stream.
        else this.ctx.waitUntil(this.runAI(agent));
      }
    }
    return msg;
  }

  /**
   * Posts an incident's message. It throws unless the message is stored, has its reminder and has its
   * push queued, and the caller posts it again with the same id until it doesn't: what was already
   * done isn't done twice, so nobody misses the alert and nobody gets it twice.
   */
  private async postAlertOnce(id: string, author: SocketInfo, text: string, alert: AlertInfo, remind: boolean): Promise<ChatMessage> {
    const todo = `undelivered:${id}`;
    const stored = this.byId(id);
    if (stored && !this.sql.exec(`SELECT 1 FROM meta WHERE k = ?`, todo).toArray().length) return stored;
    const msg = stored ?? { id, channelId: this.meta().id, userId: author.userId, userName: author.userName, text, attachment: null, alert, createdAt: Date.now() };
    if (!stored) {
      this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, '1')`, todo);
      this.store(msg);
      this.broadcast({ type: "message", message: msg });
    }
    if (remind) await this.trackAlert(msg, author.userId);
    await this.enqueueNotification(msg);
    this.sql.exec(`DELETE FROM meta WHERE k = ?`, todo);
    return msg;
  }

  /** Counts an event; false if `max` already happened within the window. */
  private allow(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    const times = (this.recentEvents.get(key) ?? []).filter((t) => now - t < windowMs);
    if (times.length >= max) {
      this.recentEvents.set(key, times);
      return false;
    }
    times.push(now);
    this.recentEvents.set(key, times);
    return true;
  }

  /** A file this person uploaded to this channel, described from R2; null for anything else. */
  private async resolveAttachment(raw: unknown, userId: string): Promise<Attachment | null> {
    const key = typeof raw === "object" && raw !== null ? (raw as { key?: unknown }).key : undefined;
    if (typeof key !== "string") return null;
    const match = FILE_KEY.exec(key);
    if (!match || match[1] !== this.meta().id) return null;
    const obj = await this.env.FILES.head(key);
    if (!obj || obj.customMetadata?.uploadedBy !== userId) return null;
    return { key, name: match[2], size: obj.size, contentType: obj.httpMetadata?.contentType ?? "application/octet-stream" };
  }

  private async checkQuota(userId: string, agent: AIAgent): Promise<string | null> {
    try {
      return await takeAIQuota(this.env, {
        userId,
        workspaceId: this.meta().workspaceId,
        provider: agent.provider,
        agentName: agent.name,
      });
    } catch (err) {
      console.error("AI quota check failed", err);
      return "The AI teammates are unavailable right now. Try again in a minute."; // fail closed: never unmetered
    }
  }

  /** A private, unsaved message to one socket, shown like a normal message from "TeamChat". */
  private notice(ws: WebSocket, text: string): void {
    this.send(ws, {
      type: "message",
      message: {
        id: `notice:${crypto.randomUUID()}`,
        channelId: this.meta().id,
        userId: "system",
        userName: "TeamChat",
        text,
        attachment: null,
        createdAt: Date.now(),
      },
    });
  }

  /** Streams the AI teammate's reply token by token to everyone in the channel, then stores it. */
  private async runAI(agent: AIAgent): Promise<void> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    const history = this.recent(AI_CONTEXT_MESSAGES);
    this.broadcast({ type: "ai_start", id, userId: agent.userId, userName: agent.name, createdAt });
    const live: ActiveStream = { userId: agent.userId, userName: agent.name, createdAt, text: "" };
    this.streams.set(id, live);

    let text = "";
    try {
      text = await streamAIReply(this.env, agent, this.meta().name, history, (delta) => {
        text += delta;
        live.text += delta;
        this.broadcast({ type: "ai_delta", id, text: delta });
      });
    } catch (err) {
      console.error(`AI error (${agent.provider})`, err);
      const reason = err instanceof Error ? err.message.slice(0, 300) : String(err);
      text = `${text ? text + "\n\n" : ""}Sorry, I ran into an error answering that: ${reason}`;
    }

    const msg = this.store({
      id,
      channelId: this.meta().id,
      userId: agent.userId,
      userName: agent.name,
      text,
      attachment: null,
      createdAt,
    });
    this.streams.delete(id);
    this.broadcast({ type: "message", message: msg }); // replaces the streaming bubble on clients
    await this.enqueueNotification(msg).catch((err) => console.error("Failed to enqueue notification", err));
  }

  /**
   * Critical alerts wait in D1 for someone to acknowledge them; the cron re-sends the push until then.
   * A RESOLVED alert from the same source (and key, if the sender gave one) closes them automatically.
   */
  private async trackAlert(msg: ChatMessage, sourceId: string): Promise<void> {
    const alert = msg.alert!;
    if (sourceId.startsWith("bot:test:")) return; // test alerts never nag
    if (alert.severity === "critical") {
      await this.env.DB.prepare(
        `INSERT OR IGNORE INTO pending_alerts (message_id, channel_id, source_id, alert_key, title, text, source_name, created_at, last_notified, incident_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(msg.id, msg.channelId, sourceId, alert.key ?? null, alert.title, msg.text.slice(0, 500), alert.source, msg.createdAt, msg.createdAt, alert.incidentId ?? null)
        .run();
    } else if (alert.severity === "resolved") {
      const open = alert.key
        ? await this.env.DB.prepare(
            `SELECT message_id FROM pending_alerts WHERE channel_id = ? AND source_id = ? AND alert_key = ? AND acked_at IS NULL`,
          )
            .bind(msg.channelId, sourceId, alert.key)
            .all<{ message_id: string }>()
        : await this.env.DB.prepare(
            `SELECT message_id FROM pending_alerts WHERE channel_id = ? AND source_id = ? AND acked_at IS NULL`,
          )
            .bind(msg.channelId, sourceId)
            .all<{ message_id: string }>();
      const ack: AckInfo = { by: "resolved automatically", at: msg.createdAt };
      for (const { message_id } of open.results) {
        this.setAck(message_id, ack);
        await this.env.DB.prepare(`UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE message_id = ?`)
          .bind(ack.by, ack.at, message_id)
          .run();
      }
    }
  }

  /** Someone tapped Acknowledge: stop the reminders and show everyone who is on it. */
  private async acknowledge(
    messageId: string,
    userName: string,
  ): Promise<{ ack: AckInfo; alreadyAcked: boolean } | { error: string; status: number }> {
    const row = this.sql
      .exec<{ alert: string | null; ack: string | null }>(`SELECT alert, ack FROM messages WHERE id = ?`, messageId)
      .toArray()[0];
    if (!row) return { error: "Message not found", status: 404 };
    const alert = row.alert ? (JSON.parse(row.alert) as AlertInfo) : null;
    if (!alert || (alert.severity !== "critical" && alert.severity !== "warning")) {
      return { error: "Only critical and warning alerts can be acknowledged", status: 400 };
    }
    if (row.ack) return { ack: JSON.parse(row.ack) as AckInfo, alreadyAcked: true };
    const ack: AckInfo = { by: userName, at: Date.now() };
    this.setAck(messageId, ack);
    await this.env.DB.prepare(`UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE message_id = ? AND acked_at IS NULL`)
      .bind(ack.by, ack.at, messageId)
      .run();
    if (alert.incidentId) {
      // The incident's other messages (an escalation, a recurrence) are the same problem.
      const others = await incidentAcknowledged(this.env, alert.incidentId, userName).catch((err) => (console.error(err), []));
      for (const id of others) this.setAck(id, ack);
    }
    return { ack, alreadyAcked: false };
  }

  private setAck(messageId: string, ack: AckInfo): void {
    const n = this.sql.exec(`UPDATE messages SET ack = ? WHERE id = ? AND ack IS NULL`, JSON.stringify(ack), messageId).rowsWritten;
    if (n) this.broadcast({ type: "ack", id: messageId, ack });
  }

  private async enqueueNotification(message: ChatMessage): Promise<void> {
    const meta = this.meta();
    const job: NotifyJob = {
      channelId: meta.id,
      channelName: meta.name,
      channelKind: meta.kind,
      message,
      onlineUserIds: [...new Set(this.sockets().map((s) => s.info.userId))],
    };
    await this.env.NOTIFY_QUEUE.send(job);
  }

  // ---- Storage helpers ----

  private store(m: ChatMessage): ChatMessage {
    this.sql.exec(
      `INSERT INTO messages (id, user_id, user_name, text, attachment, alert, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      m.id,
      m.userId,
      m.userName,
      m.text,
      m.attachment ? JSON.stringify(m.attachment) : null,
      m.alert ? JSON.stringify(m.alert) : null,
      m.createdAt,
    );
    return m;
  }

  private recent(limit: number, before = Number.MAX_SAFE_INTEGER): ChatMessage[] {
    const channelId = this.meta().id;
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT id, user_id, user_name, text, attachment, alert, ack, created_at FROM messages
         WHERE created_at < ? ORDER BY seq DESC LIMIT ?`,
        before,
        limit,
      )
      .toArray();
    return rows.reverse().map((r) => toMessage(r, channelId));
  }

  private byId(id: string): ChatMessage | null {
    const row = this.sql.exec<MessageRow>(`SELECT id, user_id, user_name, text, attachment, alert, ack, created_at FROM messages WHERE id = ?`, id).toArray()[0];
    return row ? toMessage(row, this.meta().id) : null;
  }

  /** The Worker passes channel metadata on every request; keep it so hibernated wake-ups have it. */
  private rememberMeta(req: Request): void {
    const id = req.headers.get("X-Channel-Id");
    if (!id) return;
    const meta: ChannelMeta = {
      id,
      name: req.headers.get("X-Channel-Name") ?? id,
      kind: (req.headers.get("X-Channel-Kind") as ChannelMeta["kind"]) ?? "public",
      workspaceId: req.headers.get("X-Workspace-Id") ?? this.meta().workspaceId,
    };
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('channel', ?)`, JSON.stringify(meta));
  }

  private meta(): ChannelMeta {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = 'channel'`).toArray()[0];
    const meta = row ? (JSON.parse(row.v) as Partial<ChannelMeta>) : {};
    return {
      id: meta.id ?? "unknown",
      name: meta.name ?? "unknown",
      kind: meta.kind ?? "public",
      workspaceId: meta.workspaceId ?? "default", // channels from before workspaces existed
    };
  }

  // ---- Socket helpers ----

  private sockets(exclude?: WebSocket): { ws: WebSocket; info: SocketInfo }[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== exclude && ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, info: ws.deserializeAttachment() as SocketInfo }));
  }

  private send(ws: WebSocket, frame: ServerFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* socket went away */
    }
  }

  private broadcast(frame: ServerFrame, exclude?: WebSocket): void {
    const data = JSON.stringify(frame);
    for (const { ws } of this.sockets(exclude)) {
      try {
        ws.send(data);
      } catch {
        /* ignore */
      }
    }
  }

  private broadcastPresence(closing?: WebSocket): void {
    const seen = new Map<string, string>();
    for (const { info } of this.sockets(closing)) seen.set(info.userId, info.userName);
    const online = [...seen].map(([userId, userName]) => ({ userId, userName }));
    this.broadcast({ type: "presence", online }, closing);
  }
}

type MessageRow = {
  id: string;
  user_id: string;
  user_name: string;
  text: string;
  attachment: string | null;
  alert: string | null;
  ack: string | null;
  created_at: number;
};

function toMessage(r: MessageRow, channelId: string): ChatMessage {
  return {
    id: r.id,
    channelId,
    userId: r.user_id,
    userName: r.user_name,
    text: r.text,
    attachment: r.attachment ? validAttachment(JSON.parse(r.attachment)) : null,
    alert: r.alert ? (JSON.parse(r.alert) as AlertInfo) : null,
    ack: r.ack ? (JSON.parse(r.ack) as AckInfo) : null,
    createdAt: r.created_at,
  };
}

/** Messages stored before attachments were checked could hold anything; show only well-formed ones. */
function validAttachment(a: unknown): Attachment | null {
  if (typeof a !== "object" || a === null) return null;
  const { key, name, size, contentType } = a as Record<string, unknown>;
  if (typeof key !== "string" || typeof name !== "string" || typeof size !== "number" || typeof contentType !== "string") return null;
  return { key: key.slice(0, 300), name: name.slice(0, 120), size, contentType: contentType.slice(0, 100) };
}
