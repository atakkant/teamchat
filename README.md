# TeamChat

**On-call for vibe coders, with your AI agent as first responder.**

You shipped an app (maybe with a lot of help from an AI) and now it's in production. TeamChat tells you when it breaks, wakes your phone until someone acknowledges it, gives you an AI first look at what went wrong, and hands the incident to your coding agent (Claude Code, Cursor, …), which investigates and **proposes a fix you approve**. It never deploys or changes production on its own.

It's open source and you host it yourself on Cloudflare: one Worker, no servers to run, free-tier friendly. AI is optional and billed to your own API key.

**Who it's for:** solo developers and small teams running a side project, a startup MVP or a client app, who want real alerting without paying for (or configuring) an enterprise on-call tool. It also works as a small team chat, with channels, DMs and an Android app.

![TeamChat web client](docs/screenshots/web-light.png)

## How it works (60 seconds)

1. **Deploy** the Worker with the [Deploy to Cloudflare button](#deploy-to-cloudflare) and sign up as the owner. A **Get started** checklist walks you through the rest.
2. **Connect your app:** an [uptime monitor](#alerting-server-down-app-errors) for your URL, a [heartbeat](#alerting-server-down-app-errors) for cron jobs and backups, and a webhook for errors ([snippets](#app-errors-node-nextjs-browsers-python-and-sentry) for Node, Next.js, browsers and Python, or [Sentry](#app-errors-node-nextjs-browsers-python-and-sentry)).
3. **Something breaks:** TeamChat opens an **incident** in your alerts channel. Repeats of the same error fold into it, so an error storm is one incident and one push.
4. **Your phone rings:** the Android app, [web push, ntfy or Telegram](#phone-alerts-without-the-app-web-push-ntfy-telegram). A critical alert is pushed again every 5 minutes until someone taps **Acknowledge**.
5. **AI first response (optional):** a short [triage note](#ai-first-response-triage): likely cause, confidence, what to check, a suggested next step. It's a first look, not a fix.
6. **Your coding agent takes it from there:** it reads the incident over [MCP](#coding-agents-mcp-server-and-agent-brief) (or you paste the **Agent brief**), investigates your code, explains what's wrong and proposes a fix. **You** review it and deploy.
7. When the problem goes away, the **RESOLVED** alert closes the incident, with a timeline of everything that happened.

## What it costs

**Infrastructure: usually $0.** Everything runs on Cloudflare's [Workers free plan](https://developers.cloudflare.com/workers/platform/pricing/) at small scale. The limits that matter (per day, at the time of writing):

| Free plan limit | What uses it | Typical use |
|---|---|---|
| 100,000 Worker requests | page loads, API calls, webhooks, heartbeat pings, the once-a-minute cron (1,440) | a small team stays far below |
| 100,000 D1 row writes, 5 million row reads | messages, alerts, incidents, rate-limit counters, monitor results | each monitor check writes a row: 25 monitors ≈ 36,000 writes |
| 10,000 Queue operations | push notifications and AI triage jobs (about 3 operations each) | ≈ 3,000 notifications |
| 100,000 Durable Object requests | real-time chat connections and messages | |

If you outgrow it, the Workers Paid plan is $5 a month with much higher limits. R2 (file uploads) has a free 10 GB.

**AI: your own key, only if you want it.** Nothing is sent to an AI provider unless you set a key (or explicitly choose Workers AI). Chat replies and triage use **Claude Haiku 5.5** by default ($0.10 per million input tokens, $0.50 per million output tokens):

- One **triage note** is a few thousand input tokens and at most 2,000 output tokens: about **$0.001 or less per incident**. A month with 100 incidents costs around 10 cents.
- One **@claude chat reply** reads up to 40 recent messages and writes at most 4,096 tokens: usually well under a cent.
- Quotas cap the worst case: per person, per workspace (300 AI requests a day), per server (1,000 a day) and 20 triages per workspace an hour. All configurable in `wrangler.jsonc`.
- Gemini (`GEMINI_API_KEY`) and Llama on Workers AI (Cloudflare's free daily allowance) are alternatives. What's sent where, and how to turn it off: [AI_POLICY.md](AI_POLICY.md).

**Your coding agent** (Claude Code, Cursor, …) runs on your own subscription or key, as it already does. TeamChat only gives it the incident.

## Features

- **Alerting:** uptime monitors, heartbeats for cron jobs and backups, incoming webhooks, error-reporting snippets, Sentry, and [more sources](#more-alert-sources-grafana-alertmanager-and-the-linux-server-agent) (Grafana, Alertmanager, a Linux server agent). Critical alerts push to every phone and repeat until someone acknowledges them.
- **Incidents:** repeats fold in, a timeline with the evidence (secrets redacted before they're stored), resolve by alert, by hand or by agent.
- **AI first responder:** an optional AI triage note on each incident, an MCP server and API tokens limited to chosen channels for your coding agent, and a copy-paste Agent brief.
- **Team chat:** workspaces, public and private channels, DMs, file sharing, Markdown, invite-only sign-up and roles. Mention `@claude`, `@gemini` or `@llama` in any channel and the reply streams to everyone.
- **Self-hosted:** one Cloudflare Worker with D1, R2, Durable Objects and Queues. The Android app can connect to any TeamChat server.

```
teamchat/
├── worker/     Cloudflare Worker: API, real-time channels, AI, alerting, web client
└── mobile/     Expo (React Native) app: chat + push notifications
```

<p>
  <img src="docs/screenshots/web-dark.png" alt="Dark mode" width="62%">
  <img src="docs/screenshots/web-phone.png" alt="Phone-sized browser" width="22%">
</p>

## Architecture

| Piece | Cloudflare product | File |
|---|---|---|
| REST API, auth (PBKDF2 passwords, revocable sessions) | Worker | `worker/src/index.ts`, `auth.ts`, `sessions.ts` |
| Workspaces, roles, invites | D1 | `worker/migrations/0005_workspaces_sessions.sql` |
| Rate limits and AI quotas | D1 counters | `worker/src/limits.ts` |
| Real-time channels and DMs | Durable Object per channel (WebSocket Hibernation + SQLite) | `worker/src/channel.ts` |
| Users, channels, memberships, push tokens | D1 | `worker/migrations/0001_init.sql` |
| Shared files | R2 | `index.ts` (`/files`) |
| Push notifications | Queues → Expo Push API → APNs/FCM | `worker/src/notify.ts` |
| AI teammates | Claude, Gemini and Workers AI, streamed through the channel's Durable Object | `worker/src/ai.ts` |
| Web client | Workers Assets | `worker/public/` |

**AI teammates:** mention one by name and it replies in the channel:

| Mention | Provider | Setup | Model setting (`wrangler.jsonc`) |
|---|---|---|---|
| `@ai` or `@claude` | Claude (Anthropic) | secret `ANTHROPIC_API_KEY` from console.anthropic.com | `AI_MODEL`, `AI_EFFORT` |
| `@gemini` | Gemini (Google) | secret `GEMINI_API_KEY` from aistudio.google.com | `GEMINI_MODEL` (default `gemini-flash-latest`) |
| `@llama` | Workers AI (Cloudflare) | none, it uses the Worker's `AI` binding | `WORKERS_AI_MODEL` |

**AI quotas:** every AI reply counts against the asker's quota and the workspace's quota, so nobody (including someone using a stolen account) can run up an unbounded API bill. The defaults are in `wrangler.jsonc` under `vars`: 5 requests a minute and 50 a day per person, 20 a day of those for Claude (the most expensive model), and 300 a day per workspace. Days are UTC days. When a limit is hit, only the asker sees a short notice, and nothing is sent to the AI provider. Claude replies are capped at 4,096 output tokens.

Mention several at once (`@gemini @claude which is right?`) and each one answers. They all read the same history, and each sees the others' replies labelled "(AI)", so one can review another's answer. Alerts in the history are shown to them as `[CRITICAL alert from …]` lines, so you can ask "@claude what does this alert mean?". A provider without a key replies with what to configure. Webhooks, monitors and heartbeats never trigger an AI.

**How the shared AI conversation works:** when someone mentions an AI teammate in a channel, the channel's Durable Object sends the last 40 messages to that model. Each line is labelled with its author, so the model sees a conversation between several people. The reply streams token by token over the same WebSocket to **everyone** in the channel. When it finishes, it's saved like any other message, so later questions build on it.

**Who gets a push:** in DMs, the other person. In channels, people who are `@Name`-mentioned, or everyone on `@channel` / `@here`. The sender and anyone with the channel open at that moment are skipped.

## Alerting (server down, app errors)

Any channel can be an **alert channel**: open it in the web app, click **⚙**, and turn on **Alert channel**. Every message in it is then pushed to every member's phone. Critical and warning alerts use a separate high-priority notification channel on Android, and are time-sensitive on iOS, so they get through Focus modes.

**Incidents:** a critical or warning alert opens an **incident**, shown as a card on the alert message (status, how many alerts, **Details**, **Post update**, **Resolve**). While it's open, the same alert firing again (same channel, source and `key`) **folds into it**: the count goes up and it's added to the timeline, but nothing new is posted or pushed, so an error storm is one incident and one push. A webhook alert **without a `key`** is matched by its title instead, ignoring case, numbers and long hex ids: "Job 41 failed" and "job 42 failed" are the same incident, "Database down" is another. That also means "db-1 down" and "db-2 down" are one incident, so send a `key` whenever a number tells two problems apart. A monitor or heartbeat always has one incident at a time. A warning that turns critical posts again. A **RESOLVED** alert with the same `key` resolves it, and one with no key resolves every open incident from that source; so does **Resolve** on the card, or an agent with an API token. Acknowledging the alert message acknowledges the incident and stops all its reminders.

A repeat isn't silent forever:

- **It comes back.** When an alert arrives after a quiet period (no alerts for 60 minutes, `ALERT_QUIET_MINUTES`), it posts and pushes again, a critical one starts new reminders, and an acknowledged incident is open again. The timeline says so. Acknowledging any of an incident's messages covers all of them.
- **It never stops.** A critical incident nobody has acknowledged that keeps firing posts and pushes once an hour (`ALERT_RENOTIFY_MINUTES`) after its reminders have ended, for as long as alerts keep arriving. An acknowledged one stays silent while it keeps firing: someone is on it.
- **Nobody says it's over.** A webhook incident with no alert for 24 hours (`INCIDENT_AUTO_RESOLVE_HOURS`, `0` turns this off) is resolved, and its timeline says that was automatic. Nothing is posted or pushed. If your tool reports a problem once and only speaks again when it's fixed, as Sentry's metric alerts do, raise this or turn it off. Monitors and heartbeats report their own recovery, so their incidents are never resolved this way.

Each incident keeps a **timeline**: alerts, repeats, acknowledgements, updates from people and agents, and the resolution, with the evidence: the sender's raw payload, and for monitors the HTTP status, final URL, timing, keyword result and the start of the response. Things that look like secrets (passwords, tokens, API keys, cookies, `Authorization` headers, credentials in URLs, private keys, and Slack, Discord, Telegram and TeamChat webhook URLs, also inside JSON that's been put in a string) are **redacted before they're stored**, and a very long payload is cut (about 16 KB is kept), so secrets never reach the timeline, an agent or an AI model. The chat message itself shows the alert as it was sent.

| Endpoint | Who |
|---|---|
| `GET /api/channels/:id/incidents?status=open\|resolved\|all` | channel members |
| `GET /api/incidents/:id` (with timeline) | channel members |
| `POST /api/incidents/:id/acknowledge`, `…/updates {text}`, `…/resolve {note}` | channel members |
| `GET /api/v1/incidents`, `GET /api/v1/incidents/:id` | API token with `incidents:read` |
| `POST /api/v1/incidents/:id/acknowledge`, `…/updates {text}`, `…/resolve {note}` | API token with `incidents:write` (updates: 30 an hour per token) |

**Uptime monitors** (⚙ → Uptime monitors): the Worker checks each URL every minute from Cloudflare's network. A check fails on HTTP 4xx/5xx, a timeout (10 s), a connection error, or a missing keyword if you set one. After **2 failed checks in a row** it posts a critical **DOWN** alert, and when the URL responds again it posts **RESOLVED** with how long it was down. A long outage sends one alert, not one a minute. Up to 40 monitors are checked per minute, taking turns between workspaces, and a workspace can have up to 25 monitors and 50 heartbeats. Monitors can't check private, local or reserved addresses (`localhost`, `10.x`, `192.168.x`, `169.254.x`, …) or the TeamChat server itself (the hostname you opened TeamChat on when adding the monitor); redirects are followed (up to 3) and every check and redirect is held to the same rules.

**Heartbeats** (⚙ → Heartbeats): for jobs that run on a schedule, such as backups, cron jobs and queue workers. These fail silently, so nothing else would tell you. Each heartbeat has a secret URL and an expected schedule (for example "every 1 day, alert if 30 min late"). The job calls the URL each time it succeeds. If no call arrives in time, the channel gets a critical **missed its check-in** alert, and the next call posts **RESOLVED**. A job can also call `<url>/fail` (optionally POSTing its error output) to report a failure right away. Failures reported while the incident is still open fold into it. GET, HEAD and POST all work. A crontab line that does both:

```
0 3 * * * if /path/to/backup.sh > /tmp/job.log 2>&1; then curl -fsS -m 10 --retry 3 '<url>'; else curl -fsS -m 10 --retry 3 --data-binary @/tmp/job.log '<url>/fail'; fi
```

**Incoming webhooks** (⚙ → Incoming webhooks): each webhook is a secret URL. Anything that can make an HTTP POST can send alerts to it. When you create one, choose who uses it: **a server**, or **a web page**, whose URL anyone can read (its [limits](#app-errors-node-nextjs-browsers-python-and-sentry) keep strangers from paging you or closing incidents).

```bash
curl -X POST 'https://YOUR-WORKER/api/hooks/<token>' \
  -H 'Content-Type: application/json' \
  -d '{"title":"Checkout API errors","text":"5xx rate above 5%","severity":"critical","key":"checkout-5xx"}'
```

| Field | Notes |
|---|---|
| `title` | Shown as the notification title (also accepts `subject`, `summary`) |
| `text` | Details (also `message`, `description`). Shown exactly as sent, with web addresses you can click, such as the link to a runbook |
| `severity` | `critical` / `warning` / `info` / `resolved`. Common synonyms work too: `error`, `fatal`, `warn`, `ok` |
| `key` | Optional, up to 200 characters. Names the problem (also `dedup_key`, `fingerprint`, `groupKey`): alerts with the same key are one incident, whatever their titles say, and `resolved` with that key closes only it. Without a key, critical and warning alerts are grouped by title, and `resolved` closes every open incident from the webhook |

A `200` answer means the alert is in the channel (or was counted into its open incident) and its notifications are queued. If TeamChat can't post it, it answers `503`: send it again. For critical and warning alerts a retry never posts the message twice, so it's safe to retry on any 5xx answer or timeout (`curl --retry 3`). Monitors and heartbeats try again by themselves every minute.

A plain-text body works too and arrives as an `info` alert. Grafana, Alertmanager and Sentry payloads are recognised automatically (see [more alert sources](#more-alert-sources-grafana-alertmanager-and-the-linux-server-agent)). Messages from webhooks never trigger chat AI replies.

Sending an alert from your own app's error handler, for example in Node.js:

```js
process.on("uncaughtException", async (err) => {
  await fetch(process.env.ALERT_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: `Crash in ${process.env.SERVICE_NAME}`,
      text: err.stack,
      severity: "critical",
      key: `crash:${process.env.SERVICE_NAME}:${err.name}`, // the same crash again joins the open incident
    }),
  });
  process.exit(1);
});
```

**Acknowledge:** critical and warning alerts have an **Acknowledge** button in the app, the web client and on the phone notification itself. Everyone in the channel sees who acknowledged it. A critical alert nobody has acknowledged is pushed again every 5 minutes, up to 12 times (then hourly, if it's still firing). A **RESOLVED** alert from the same source closes it automatically. For webhooks, send the same `key` on the problem and its resolution (`dedup_key`, `fingerprint` and Alertmanager's `groupKey` also work). Without a key, alerts are grouped by title, and a RESOLVED alert closes every open alert from that webhook.

### App errors: Node, Next.js, browsers, Python and Sentry

[`examples/error-reporting/`](examples/error-reporting) has copy-paste snippets that send uncaught errors to a webhook: Node.js/Express, Next.js (server `onRequestError` and the browser error boundary), any website (`window.onerror` and unhandled rejections) and Python. Each sends a dedup key built from the error itself, so the same error firing again folds into the open incident, and throttles itself. Each has a sample payload to try with `curl`. Browser snippets need their own webhook, created with **Used by: a web page**, since browser code can't keep its URL secret. For such a webhook TeamChat turns `critical` into `warning`, ignores `resolved`, and accepts 20 alerts a minute (120 for a server's) and 20 new incidents or info messages an hour.

**Sentry** webhooks are recognised too (issue alerts, issues, metric alerts, errors, and the legacy WebHooks plugin): the incident gets the error's title, the culprit, top stack frames and a link back, it's keyed by the Sentry issue, and resolving the issue in Sentry resolves it. Setup is in the [examples README](examples/error-reporting/README.md#sentry). Vercel log drains aren't supported yet.

Webhooks also accept JSON sent as `text/plain` when it's an object with a `title` (what `navigator.sendBeacon` sends).

### Phone alerts without the app: web push, ntfy, Telegram

Each person chooses how they're woken up, under the account menu → **Phone alerts** (web). Any combination works, alongside the Android/iOS app's pushes. Reminders for an unacknowledged critical alert go to every one of them.

- **Web push.** **Turn on for this browser** subscribes the browser (Chrome, Edge, Firefox, Safari) to push notifications, which arrive even when TeamChat is closed. Alerts have an **Acknowledge** button on the notification; clicking the notification opens the channel. On Android, open TeamChat in Chrome and use **Install app** / **Add to Home screen** for an app-like icon. On iPhone and iPad (iOS 16.4 or later), add TeamChat to the Home Screen first (Share → Add to Home Screen) and turn it on from there: Safari only allows web push for installed web apps. The server makes its own VAPID keys the first time they're needed and keeps them in D1; there's nothing to configure. Optionally set `VAPID_SUBJECT` (a `mailto:` or `https:` contact for push services).
- **ntfy.** Install the [ntfy](https://ntfy.sh) app, subscribe to a hard-to-guess topic, and add it (ntfy.sh, or your own ntfy server with an optional access token). Critical alerts use priority 5 (max), warnings priority 4, and alerts carry an **Acknowledge** action that acknowledges straight from the notification.
- **Telegram.** Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), paste its token, send the bot any message and press **Find my chat**. Alerts arrive as messages with an **Acknowledge** button, which opens a page with one button (so link previews can't acknowledge anything).

Each route sends either *critical and warning alerts* (with their RESOLVED, and your agent's updates on incidents at normal priority) or *critical alerts only*. Chat messages, info alerts and AI triage notes don't go to ntfy or Telegram: a triage note follows seconds after the alert that just rang, so read it in the channel or the incident's timeline. (The app and web push get it like any other message, if the channel notifies for every message.) If the Android app's push service, a browser's, ntfy or Telegram can't be reached, or answers 429 or 5xx, only that destination is tried again: after 10 seconds, then 30 seconds, 2, 5 and 10 minutes. An alert isn't retried once someone has acknowledged or resolved its incident, and errors that won't go away (a wrong token or chat id) aren't retried; they show under the route. **Send a test alert** checks everything you've set up. Topic names, tokens and chat ids are encrypted in D1 (AES-GCM, with a key derived from `JWT_SECRET`) and never shown again; changing `JWT_SECRET` means adding routes again. Acknowledge links are signed, name the alert and the person, expire after a day, and still require that person to be in the channel. ntfy servers must be public `https` URLs, and web push only goes to real browser push services. Links in notifications use the URL you opened TeamChat on when setting them up, or `PUBLIC_URL` if you set it.

## Workspaces, roles and invites

- **Sign-up is invite-only.** On a new deployment, the first account becomes the owner of the first workspace (with `SETUP_TOKEN` set, only if it signs up with that code). After that, nobody can sign up without an invite link. A workspace admin creates one under **People & invites** (role, how many uses, and expiry; default: one use, 7 days). Links look like `https://…/#invite=CODE`. The code is in the `#` part, which browsers never send to servers; the app only sends it in a request body, never a URL, and only its hash is stored. Invites can be revoked.
- **Several teams on one deployment.** Each workspace has its own channels, `#general`, people and DMs. People only see the members of workspaces they're in. Anyone can create a new workspace (the top-left menu on the web) and becomes its owner, unless the server sets `ALLOW_WORKSPACE_CREATION` to `"false"`. Someone with an account joins another workspace by opening its invite link while signed in, or pasting it into the app.
- **Roles** (per workspace):

  | | Member | Admin | Owner |
  |---|---|---|---|
  | Chat, create channels, acknowledge alerts | ✓ | ✓ | ✓ |
  | See monitors, heartbeats, webhooks | ✓ | ✓ | ✓ |
  | Change alert settings; add or delete monitors, heartbeats, webhooks; send test alerts | | ✓ | ✓ |
  | Invite members, remove members; create and revoke API tokens | | ✓ | ✓ |
  | Invite admins, change roles, remove admins and owners | | | ✓ |

  A workspace always keeps at least one owner. Removing someone takes effect immediately: their channel memberships are deleted and their open connections are closed. If they're in no workspace any more, all their sessions are signed out.

## API tokens (for coding agents and scripts)

A workspace admin creates tokens on the web under the account menu → **AI and agents**. Each token:

- belongs to one workspace and only sees the **channels picked when it was created** (by default, the admin's alert channels). It never sees DMs, and only channels the admin creating it is in can be picked;
- has **scopes**: `incidents:read`, `incidents:write` (acknowledge, post updates, resolve) and `monitors:read`;
- is shown **once** (it starts with `tca_`); only its SHA-256 hash is stored, along with who created it, when it was last used and an optional expiry;
- works only on the token endpoints (`/api/v1/…` and the [MCP server](#coding-agents-mcp-server-and-agent-brief)). It can't sign in, read chat, open WebSockets or change settings, and a person's session can't call the token endpoints either;
- is limited to 60 requests a minute;
- stops working on its next request when it's revoked, when it expires, or when the admin who created it stops being an admin of that workspace.

Its actions show in channels as **Agent (token name)**. A workspace can have up to 20 active tokens.

```bash
curl -H "Authorization: Bearer tca_…" https://YOUR-WORKER/api/v1/token      # what this token can see
curl -H "Authorization: Bearer tca_…" https://YOUR-WORKER/api/v1/monitors   # monitors and heartbeats (monitors:read)
curl -H "Authorization: Bearer tca_…" https://YOUR-WORKER/api/v1/incidents  # open incidents (incidents:read)
```

## AI first response (triage)

When an incident opens, TeamChat can post a short **AI triage** note in the channel: likely cause, confidence, what to check and a suggested next step. It's a first look for whoever is woken up, not a fix: the AI has no tools, can't take any action, and the note says it's AI-generated.

- **What's sent:** only that incident's context (title, severity, source, the first alert's text and evidence, the latest payload with secrets redacted), never the channel's chat history. Alert content is wrapped as data, and the model is told never to follow instructions in it.
- **When:** once per incident. Repeats that fold into an open incident and escalations don't trigger it again; a new incident after a resolve does.
- **Which model:** account menu → **AI and agents** (workspace admins). *Automatic* (the default) uses Claude if `ANTHROPIC_API_KEY` is set, otherwise Gemini if `GEMINI_API_KEY` is set, otherwise triage is off. You can also pick a provider explicitly, Llama on Workers AI, or *Off*. Without any key it's skipped cleanly.
- **Cost and limits:** it's billed to the provider account whose key you set. Each triage is one short request (a few thousand input tokens, at most 2,000 output tokens; with the default Claude Haiku that is well under a tenth of a cent) and counts against the workspace's and the server's daily AI quotas shared with chat, plus at most 20 triages per workspace an hour. Over a limit, the incident's timeline says it was skipped.
- Alerts, monitors and webhooks still never trigger chat AI replies, and the triage note can't either (it can't mention anyone).

## Coding agents: MCP server and Agent brief

Your coding agent (Claude Code, Cursor, …) can be the **first responder**: it reads the incident and its evidence, investigates your code, explains what's wrong in plain language and **proposes a fix you approve**. It never deploys or changes production; that stays with you.

**MCP server.** The Worker serves a remote [MCP](https://modelcontextprotocol.io) endpoint at `https://YOUR-WORKER/mcp` (Streamable HTTP, stateless, JSON responses), authenticated with an [API token](#api-tokens-for-coding-agents-and-scripts). It speaks protocol revision `2026-07-28` (with `server/discover`) and the earlier `2025-03-26` to `2025-11-25` revisions (with `initialize`). Tools, shown only when the token has the scope:

| Tool | Scope | What it does |
|---|---|---|
| `list_open_incidents` | `incidents:read` | Open and acknowledged incidents (optionally resolved ones too) |
| `get_incident` | `incidents:read` | One incident with its timeline and evidence, secrets redacted |
| `acknowledge_incident` | `incidents:write` | "I'm on it": stops the reminder pushes |
| `post_incident_update` | `incidents:write` | Posts findings to the channel (pushed to phones, and to ntfy and Telegram routes set to critical and warning) and the timeline |
| `resolve_incident` | `incidents:write` | Resolves it (the server tells the agent to do this only after you confirm) |
| `list_monitors` | `monitors:read` | Uptime monitors and heartbeats with their status |

Create a token with the incident scopes (account menu → **AI and agents**); the dialog then shows these snippets filled in. **Claude Code**:

```bash
claude mcp add --transport http teamchat https://YOUR-WORKER/mcp --header "Authorization: Bearer tca_…"
```

**Cursor**: in `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` for every project). Don't commit a file that contains the token.

```json
{
  "mcpServers": {
    "teamchat": {
      "url": "https://YOUR-WORKER/mcp",
      "headers": { "Authorization": "Bearer tca_…" }
    }
  }
}
```

Then ask the agent something like *"Check TeamChat for open incidents and investigate the newest one."*

**Agent brief.** Every incident card has an **Agent brief** button (web: a dialog with **Copy**; Android: the share sheet). It's a ready-to-paste prompt with the incident summary, the evidence, what to investigate for that kind of alert, and the ground rules: investigate, explain, propose a fix for review, don't deploy. It works without MCP. Tokens can fetch it too: `GET /api/v1/incidents/:id/brief`.

**Prompt injection.** Alert content comes from outside, so the brief puts every piece of it, including the title and the names of the source, channel and people, inside code fences (longer than any fence in the content, so it can't close them) and tells the agent to treat it as data. Outside the fences there is only fixed text and values TeamChat generates (ids, status, severity, times, counts). The MCP server's instructions and the `get_incident` description say the same. Tokens can't reach chat, settings or anything outside their channels' incidents and monitors.

## Sessions and sign-in

- A sign-in creates a **session**: a random token whose hash is stored in D1. It ends after **14 days without use**, or 90 days after sign-in, whichever comes first. Signing out revokes it on the server.
- **Signed-in devices** (web sidebar) lists your sessions. Sign out one device (a lost phone), or everywhere except the current one. Signing a session out also closes its open connections and stops its push notifications.
- **Change password** (web sidebar, or the account button in the Android app) signs out every other session.
- The token is only accepted in the `Authorization` header, never in a URL, so it can't end up in logs. WebSockets (which browsers can't add headers to) use a **one-minute ticket** from `POST /api/channels/:id/ws-ticket`, tied to that channel and session. Files are fetched with the header, or opened through a **two-minute signed link** for that one file, which stops working if the session that made it is signed out or leaves the channel (`POST /api/files/link`).
- Uploaded files are served from the app's own domain, so they're treated as untrusted: only PNG, JPEG, GIF, WebP and plain text open in the browser, and everything else (HTML, SVG, PDF, …) downloads. Every file is also sent with a sandboxing Content-Security-Policy, so a script inside one can't run.
- The web app is sent with a strict Content-Security-Policy (`worker/public/_headers`): only its own scripts run, and it can't be embedded in another site's frame.
- Sign-in attempts are rate-limited: 30 per 15 minutes per IP, and wrong passwords for one email (10 per 15 minutes from one IP, 100 an hour in total). Only wrong passwords count, so your own correct sign-ins never use up the limit. The trade-off: someone guessing from several IP addresses can reach the 100-an-hour total and block sign-ins to that email for up to an hour. Devices that are already signed in stay signed in. Sign-ups, invite lookups, webhook posts and heartbeat failure reports (120 a minute each) are limited too.
- In a channel, a person can send up to 20 messages in 10 seconds and use `@channel`/`@here`/`@everyone` 3 times in 10 minutes. AI replies have a server-wide daily ceiling (`AI_LIMIT_SERVER_PER_DAY`) on top of the per-person and per-workspace quotas.
- Opening someone's invite link while signed in asks before joining their workspace.

### Two-step sign-in

Each person can turn on **Two-step sign-in** for their own account (web sidebar, account menu). After the password, signing in then also needs a 6-digit code from an authenticator app.

- Turning it on needs your password and a first code from the app. You then get **ten recovery codes**, each good for one sign-in if you lose your phone. They're shown once.
- A code works once, and 20 tries an hour are allowed per account.
- The secret is sealed with a key derived from `JWT_SECRET`, and only hashes of the recovery codes are stored. If you change `JWT_SECRET`, the app's codes stop working: sign in with a recovery code, then turn two-step sign-in off and on again.
- The QR code is drawn in your browser. Nothing is sent to a QR code service.
- Devices that are already signed in stay signed in.
- The Android app asks for the code too. Builds from before January 2027 can't: they keep working where they're already signed in, but need an update to sign in again. Turning two-step sign-in on or off is done in the web app.

### Locked out? Reset the owner password

There's no email, so "forgot password" works through your Cloudflare account instead. From `worker/`, signed in to Wrangler:

```bash
npm run reset-owner-password
```

It prints a one-time link (`https://your-server/#reset=…`). Open it, choose a new password, and you're signed in (with two-step sign-in on, you still need a code). If there are several owners, add `-- --email you@example.com`; if it can't tell your server's address, add `-- --url https://your-server`. For a local dev server, add `-- --local`.

- Only someone who can run Wrangler against your Cloudflare account can make a link. The database stores only a SHA-256 hash of it.
- A link works **once** and for **one hour**. Using it signs that account out everywhere and clears its other links.
- Owners and admins can still help other people: remove and re-invite them, or (for owners) run the script with their email if they're an owner too.
- Reset attempts are rate-limited (20 per 15 minutes per IP).
- **Lost the phone and the recovery codes?** Add `-- --turn-off-two-step --email you@example.com`. It works for anyone's account, not only owners. Two-step sign-in is turned off when the link is used.

## Tests

```bash
cd worker
npm test                 # unit tests, then integration tests
npm run test:unit        # pure functions (alert parsing, mentions, signing), a few seconds
npm run test:integration # starts a real `wrangler dev` with an empty local database per file
```

The integration tests (`worker/test/*.test.mjs`) run the real Worker, Durable Objects, D1 and Queues locally. They cover invite-only sign-up, sessions and revocation, WebSocket tickets, file links, roles, workspace separation, AI quotas, webhook alerts, acknowledge and reminders, and heartbeats. They need no Cloudflare account: they run with a copy of the config without the Workers AI binding, and never call an AI provider. GitHub Actions runs them on every push (`.github/workflows/ci.yml`).

## Run locally

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars        # then set JWT_SECRET (and ANTHROPIC_API_KEY for AI replies)
npm run db:migrate:local
npm run dev                           # http://localhost:8787
```

Open http://localhost:8787 and create the first account (it becomes the owner). Under **People & invites**, create an invite link and open it in a private window to create a second account, then chat between them. Without an API key, `@ai` answers with a "not configured" message.

## Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/atakkant/teamchat/tree/main/worker)

**One click:** the button copies the `worker/` folder into a new repository in your GitHub or
GitLab account, creates the D1 database, R2 bucket and queue in your Cloudflare account, asks
for the secrets (`JWT_SECRET` is required, `SETUP_TOKEN` is recommended, the AI keys are
optional), runs the database migrations and deploys. Later pushes to that repository redeploy,
and every deploy applies new migrations first (`npm run deploy` does both). Then open the
Worker's URL and create the owner account (below); a **Get started** checklist walks you
through watching your app, choosing how you're woken up, connecting AI and sending a test
alert.

**With Wrangler:** you need a Cloudflare account and Node.js 22.

```bash
git clone https://github.com/atakkant/teamchat && cd teamchat/worker
npm ci
npx wrangler login
npx wrangler secret put JWT_SECRET              # a long random string, e.g. from `openssl rand -base64 48`
npx wrangler secret put SETUP_TOKEN             # recommended: e.g. from `openssl rand -hex 24`, see below
npx wrangler secret put ANTHROPIC_API_KEY       # for @claude and AI triage (optional)
npx wrangler secret put GEMINI_API_KEY          # for @gemini (optional)
npm run deploy                                  # applies migrations, then deploys
```

Wrangler creates the D1 database, R2 bucket and queue on the first deploy if they don't exist
(older Wrangler versions: create them first with `npx wrangler d1 create teamchat`,
`npx wrangler r2 bucket create teamchat-files` and `npx wrangler queues create teamchat-notify`).
If the first `wrangler secret put` asks to create the Worker, say yes.

Check Cloudflare's current plan limits for Workers, D1, Durable Objects and Queues; a solo
developer or small team fits in the free and lowest paid tiers.

Then create the first account straight away: it becomes the owner of the server.

- **With `SETUP_TOKEN` set** (recommended), only someone who has the code can create that
  account. Open `https://<your-worker>/#invite=<SETUP_TOKEN>` (or paste that link into the app)
  and sign up. Use at least 20 characters of letters, digits, `-` or `_` (`openssl rand -hex 24`
  is fine; base64 output is not, because of `+`, `/` and `=`), or the setup banner shows an
  error. Until then the server looks like any other invite-only server, so nobody scanning
  for new deployments can tell it hasn't been claimed. The code stops working once the first
  account exists, and you can delete the secret afterwards.
- **Without it**, whoever signs up first becomes the owner, so do it right after deploying.

Invite your team from **People & invites**.

Settings for self-hosters, under `vars` in `wrangler.jsonc`:

- `AI_MODEL`, `AI_EFFORT` and `AI_LIMIT_*`: the Claude model, effort level and AI quotas. You pay
  for the AI replies, so pick the model with that in mind. The default is Claude Haiku 5.5
  (`claude-haiku-5-5`, $0.10 per million input tokens and $0.50 per million output tokens at the time of
  writing), the cheapest. Claude Sonnet 5.5 costs 20 times as much and Claude Opus 5.5 40 times. `AI_MODEL` takes any model ID from
  [Anthropic's model list](https://docs.claude.com/en/docs/about-claude/models/overview).
- `ALERT_QUIET_MINUTES`, `ALERT_RENOTIFY_MINUTES` and `INCIDENT_AUTO_RESOLVE_HOURS`: when an open
  incident notifies again, and when a silent one is resolved (see
  [Alerting](#alerting-server-down-app-errors)).
- `ALLOW_WORKSPACE_CREATION`: `"false"` stops members creating their own workspaces on your
  server. You can still invite people to the existing ones.
- `APP_NAME`: this server's name on the sign-in page, in authenticator apps and under the icon of
  the installed web app, so you can tell several servers apart. To change the icon too, replace
  `icon-192.png`, `icon-512.png` and `apple-touch-icon.png` in `worker/public/`.
- `DATA_JURISDICTION`: see [Keep the data in the EU](#keep-the-data-in-the-eu).

- To use your own domain, add a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) to the Worker.
- **Updating:** pull the latest code (with the button: sync your copy from this repository) and run `npm run deploy`, which applies new migrations first.

### Keep the data in the EU

Only for a **new** server: Cloudflare fixes where a database, a bucket and a channel are stored when each is created. Before the first deploy:

1. Create the database and the bucket in the EU:
   ```bash
   npx wrangler d1 create teamchat --jurisdiction eu
   npx wrangler r2 bucket create teamchat-files --jurisdiction eu
   ```
2. In `wrangler.jsonc`, add `"jurisdiction": "eu"` to the entries in `d1_databases` and `r2_buckets`, and set `DATA_JURISDICTION` to `"eu"`. The setting is for the channels, where messages are stored.
3. Deploy, create the owner account, open a channel, then check that `https://your-server/api/health` says `"channelStorage":"eu"`.

The first use of a channel fixes the choice. On a server that already has accounts, the setting is ignored: its channels would otherwise look empty.

This covers what TeamChat stores: accounts, messages, files, alerts and incidents. It doesn't cover the Worker itself (it runs close to whoever calls it), its logs or the notification queue, and notifications leave through the push service, ntfy or Telegram you choose. `wrangler dev` can't store channels in a jurisdiction, so leave the setting empty for local development.

### Watch TeamChat itself

`GET /api/health` answers `200` while the job that runs every minute (monitors, heartbeats, reminders) is working, and `503` if it hasn't finished without errors for five minutes. It needs no sign-in and contains no private data.

Check it from somewhere that doesn't depend on Cloudflare. [`examples/health-check/teamchat-health.yml`](examples/health-check/teamchat-health.yml) is a GitHub workflow that does it twice an hour and emails you when it fails. GitHub may start scheduled workflows late, and it stops them in public repositories without activity for 60 days, so treat it as a safety net, not as a second alarm. The check doesn't notice a push service that is down: send yourself a test alert now and then.

## Mobile app

The app works with any TeamChat server: the sign-in screen has a **Server** field, and pasting
an invite link fills it in. To build and distribute your own copy:

```bash
cd mobile
npm ci
cp .env.example .env
```

1. In `.env`, set `APP_ID` (for example `com.yourname.teamchat`) and, optionally, `TEAMCHAT_SERVER_URL`, the server the sign-in screen suggests. For local development, use your computer's LAN IP (for example `http://192.168.1.20:8787`) and run the Worker with `npx wrangler dev --ip 0.0.0.0`.
2. Push notifications need an [EAS](https://expo.dev/eas) project: run `npx eas-cli@latest init` and put the project id in `EAS_PROJECT_ID` (and your Expo account in `EXPO_OWNER`).
3. **Android push:** create a Firebase project, add an Android app with your `APP_ID`, download `google-services.json` into `mobile/` (it's git-ignored), and upload an FCM service-account key to EAS ([Expo docs](https://docs.expo.dev/push-notifications/fcm-credentials/)). **iOS:** you need an Apple Developer account; EAS sets up the APNs key for you.
4. Builds on Expo's servers don't see your `.env` or `google-services.json`. Add them as EAS environment variables:
   ```bash
   npx eas-cli@latest env:set --environment preview --environment production --name APP_ID --value com.yourname.teamchat --visibility plaintext
   npx eas-cli@latest env:set --environment preview --environment production --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json --visibility secret
   ```
   Do the same for `EAS_PROJECT_ID`, `EXPO_OWNER` and `TEAMCHAT_SERVER_URL`.
5. Build an installable Android APK with `npx eas-cli@latest build --platform android --profile preview`, or a development build with `--profile development` and run `npx expo start`.

Push notifications don't work in Expo Go on Android. Tapping a notification opens that channel or DM.

**Updating dependencies:** the app's packages are pinned by the Expo SDK, so update them with `npx expo install --fix` (check with `npx expo install --check`) rather than `npm update`. Dependabot only opens security updates for `mobile/`.

## More alert sources: Grafana, Alertmanager and the Linux server agent

### Grafana and Prometheus Alertmanager

Their alerting payloads are recognised automatically: create an incoming webhook (⚙ → Incoming webhooks) and point a Grafana **webhook contact point**, or an Alertmanager `webhook_configs` receiver, at its URL. Alert names, instances and annotations become the incident's title and text, the payload (secrets redacted) is kept as evidence, firing alerts open or fold into an incident, and resolved ones close it. The group key is the dedup key.

### Linux server agent

`worker/public/agent/` is a small bash agent that is served by the Worker. It runs every minute from a systemd timer. Each run it pings a heartbeat, so you hear about it if the server dies, freezes or loses its network. It also checks the server and posts to a webhook when something breaks, and again when it recovers:

| Check | Severity |
|---|---|
| A listed systemd service isn't active, or any systemd unit has failed | critical, with its last log lines |
| A Docker container is unhealthy or restarting, or a listed container isn't running | critical, with its last log lines |
| Disk ≥ 90% / ≥ 97% | warning / critical |
| Available memory < 10% | warning |
| Server rebooted | info |

Install it with a heartbeat (every 1 min, 3 min grace) and a webhook from ⚙:

```bash
curl -fsSL https://YOUR-WORKER/agent/install.sh | sudo SERVICES='nginx postgresql' CONTAINERS='app' bash
```

It asks for the heartbeat and webhook URLs, so they stay out of your shell history and the process list. (For unattended installs, pass `HEARTBEAT_URL='…' WEBHOOK_URL='…'` the same way as `SERVICES`.) It only downloads the agent over HTTPS.

**Logs can contain personal data.** With `SEND_LOGS=no` (passed like `SERVICES`), alerts name the problem and the command that shows its logs, but no log line leaves the server.

Settings live in `/etc/teamchat-agent.conf`. Run `teamchat-agent --test` to send a test alert.

Treat a webhook URL like a password: anyone who has it can post to the channel. If one leaks, delete it in ⚙ and create a new one.

## Not built yet (natural next steps)

- **Unread counts and badges.** Track a last-read message per user in D1. Today each client only has a socket for the channel it has open.
- **Threads and reactions.** Add a `parent_id` column and a `reaction` frame type.
- **AI over documents.** Extract text from uploads in a queue job, embed it into Vectorize and give Claude a search tool.
- **Search.** Use D1 FTS5, or index messages from the Durable Objects.
- **Per-channel roles.** Roles are per workspace; a channel can't yet have its own admins.
- **Deleting an account.** Removing someone from a workspace ends their access, but their messages stay in the channels. There's no self-service account deletion or data export yet.
- **Vercel log drains** as an alert source. Until then, use the [error-reporting snippets](#app-errors-node-nextjs-browsers-python-and-sentry) or Sentry.
- **Self-service password reset and email verification.** Both need an email provider. Today you can change your password while signed in, owners can [reset their own password with Wrangler](#locked-out-reset-the-owner-password), and anyone else who forgets theirs is removed and re-invited by an owner or admin.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md); you'll be asked to sign the [Contributor License Agreement](CLA.md) on your first pull request. Please report security problems privately as described in [SECURITY.md](SECURITY.md). How AI is used to build the project, and what the product sends to AI providers, is in [AI_POLICY.md](AI_POLICY.md).

## License

Copyright (C) 2026 Atakan Tuncer.

TeamChat is free software: you can redistribute it and/or modify it under the terms of the
[GNU Affero General Public License](LICENSE), version 3 only. If you run a modified version of
TeamChat as a service for other people, the AGPL requires you to make your modified source code
available to them.

For other licensing arrangements (for example a commercial licence), contact the maintainer.
