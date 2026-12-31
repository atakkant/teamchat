export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  CHANNEL: DurableObjectNamespace;
  NOTIFY_QUEUE: Queue<QueueJob>;
  ASSETS: Fetcher;
  JWT_SECRET: string;
  SETUP_TOKEN?: string; // optional: the code the first account must sign up with
  ALLOW_WORKSPACE_CREATION?: string; // "false" stops members creating workspaces
  APP_NAME?: string; // the name on the sign-in page and the installed web app (default TeamChat)
  DATA_JURISDICTION?: string; // "eu" keeps a new server's channels in the EU (see channel-storage.ts)
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL: string;
  AI?: Ai; // Workers AI binding (optional: @llama says it isn't configured without it)
  WORKERS_AI_MODEL: string;
  TRIAGE_FAKE_REPLY?: string; // tests only: replaces the triage model call
  VAPID_SUBJECT?: string; // contact for push services (mailto: or https: URL)
  PUBLIC_URL?: string; // this server's URL, for links in ntfy/Telegram/web push (else remembered from requests)
  TELEGRAM_API_BASE?: string; // tests only (default https://api.telegram.org)
  PUSH_TEST_ORIGIN?: string; // tests only: an extra allowed web push / ntfy origin
  AI_MODEL: string;
  AI_EFFORT: string;
  AI_NAME: string;
  // Alert timing (numbers as strings, from wrangler vars). Defaults are in alert-timing.ts.
  ALERT_QUIET_MINUTES?: string;
  ALERT_RENOTIFY_MINUTES?: string;
  INCIDENT_AUTO_RESOLVE_HOURS?: string;
  // AI quotas (numbers as strings, from wrangler vars). Defaults are in limits.ts.
  AI_LIMIT_PER_MINUTE?: string;
  AI_LIMIT_PER_DAY?: string;
  AI_LIMIT_CLAUDE_PER_DAY?: string;
  AI_LIMIT_WORKSPACE_PER_DAY?: string;
  AI_LIMIT_SERVER_PER_DAY?: string;
}

export interface Attachment {
  key: string; // R2 object key
  name: string;
  size: number;
  contentType: string;
}

export type Severity = "info" | "warning" | "critical" | "resolved";

/** Present on messages posted by webhooks and uptime monitors. */
export interface AlertInfo {
  severity: Severity;
  title: string;
  source: string; // webhook, monitor or heartbeat name
  /** Optional dedupe key: a RESOLVED alert with the same key closes the matching open alert. */
  key?: string | null;
  /** The incident this alert opened, repeated or resolved (critical/warning alerts and their RESOLVED). */
  incidentId?: string | null;
}

export interface AckInfo {
  by: string; // user name, or "resolved automatically"
  at: number;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  userId: string; // "ai"/"ai:<provider>" for AI teammates, "bot:<id>" for webhooks and monitors, "system" for private notices
  userName: string;
  text: string;
  attachment: Attachment | null;
  alert?: AlertInfo | null;
  ack?: AckInfo | null; // set when a critical/warning alert has been acknowledged
  createdAt: number;
}

/** Queued when an incident opens; the consumer runs the AI triage (see triage.ts). */
export interface TriageQueueJob {
  kind: "triage";
  incidentId: string;
}

/** Sent from a channel Durable Object to the notification queue. */
export interface NotifyJob {
  kind?: "notify";
  channelId: string;
  channelName: string;
  channelKind: "public" | "private" | "dm";
  message: ChatMessage;
  /** Users with an open WebSocket on this channel right now; they don't need a push. */
  onlineUserIds: string[];
  /** Set when the cron re-sends an unacknowledged critical alert (1, 2, ...). */
  reminder?: number;
}

/** Queued for the destinations of a notification that couldn't be reached; the others already have it. */
export interface RetryJob {
  kind: "retry";
  job: NotifyJob;
  /** Expo push tokens, web push endpoints and alert route ids. */
  only: string[];
  /** 1 for the first retry. */
  attempt: number;
}

export type QueueJob = NotifyJob | RetryJob | TriageQueueJob;

/** Frames sent from server to clients over the channel WebSocket. */
export type ServerFrame =
  | { type: "history"; messages: ChatMessage[] }
  | { type: "message"; message: ChatMessage }
  | { type: "ai_start"; id: string; userId: string; userName: string; createdAt: number }
  | { type: "ai_delta"; id: string; text: string }
  | { type: "typing"; userId: string; userName: string }
  | { type: "presence"; online: { userId: string; userName: string }[] }
  | { type: "ack"; id: string; ack: AckInfo }
  | { type: "incident"; incident: unknown }
  | { type: "error"; error: string };

/** Frames sent from clients to the server. */
export type ClientFrame =
  | { type: "send"; text: string; attachment?: Attachment | null; clientId?: string }
  | { type: "typing" };
