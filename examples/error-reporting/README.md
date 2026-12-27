# Send your app's errors to TeamChat

Copy-paste snippets that turn uncaught errors into TeamChat incidents. Each one posts to an
[incoming webhook](../../README.md#alerting-server-down-app-errors) (channel ⚙ → **Incoming webhooks**)
with a **dedup key** (the error's type, its message with numbers and ids removed, and where it was
thrown), so the same error firing again folds into the open incident instead of paging you again.
Each also throttles itself (once a minute per error, 20 reports a minute), and TeamChat limits each
webhook to 120 alerts a minute (20 for a web page's webhook).

| File | For | Catches |
|---|---|---|
| [`node.js`](node.js) | Node.js, Express, Fastify | uncaught exceptions, unhandled rejections, Express 5xx errors (`teamchatExpress` middleware), anything you pass to `reportError` |
| [`nextjs-instrumentation.ts`](nextjs-instrumentation.ts) | Next.js 15+ server | errors in server components, route handlers, server actions and middleware (`onRequestError`) |
| [`nextjs-global-error.tsx`](nextjs-global-error.tsx) | Next.js browser | errors caught by the App Router's error boundary |
| [`browser.js`](browser.js) | any website | `window.onerror` and unhandled promise rejections |
| [`python.py`](python.py) | Python 3.10+ (Flask, FastAPI, Django, scripts) | uncaught exceptions (also in threads), anything you pass to `report_error` |

Server snippets read the webhook URL from `TEAMCHAT_WEBHOOK_URL`; keep it secret, like a password.

**Browser code can't keep a secret**: anyone who opens your site can read the URL in it. Make a
separate webhook for browser errors, with **Used by: a web page**, and never put a server's webhook
in browser code. TeamChat holds a web page's webhook to less, whatever is sent to it:

- `critical` arrives as `warning`, so a stranger can't wake you up all night. Browser errors are
  always warnings; to be paged for something, report it from your server.
- `resolved` is ignored, so nobody can close your incidents.
- It takes 20 alerts a minute, and opens at most 20 new incidents (or info messages) an hour. After
  that it answers `429`; repeats of open incidents are still counted.

Delete and recreate it if it's ever abused.

Error messages and stack traces go into the chat message as they are. In the stored payload (the
incident timeline, the agent brief, AI triage) things that look like secrets are redacted, but don't
put secrets into the `context` you add.

## Try it

Each snippet has a sample payload in [`test-payloads/`](test-payloads). Send one to see the incident it makes:

```bash
curl -X POST -H "Content-Type: application/json" --data @test-payloads/node.json "$TEAMCHAT_WEBHOOK_URL"
```

## Sentry

Already using Sentry? Point it at a TeamChat webhook instead: in Sentry, **Settings → Developer
Settings → Custom Integrations → Create New Integration → Internal Integration**, paste the webhook
URL as the **Webhook URL**, turn on **Alert Rule Action**, and under **Webhooks** tick **issue**.
Then add the integration as an action in your alert rules. TeamChat recognises:

| Sentry sends | Becomes |
|---|---|
| Issue alert (`event_alert`) | an incident titled with the error, with the rule name, culprit, release, top stack frames and a link back; keyed by the Sentry issue |
| Issue `created` / `unresolved` (`issue`) | an incident (new issue / regression); `resolved` in Sentry resolves it; `assigned` and `archived` are ignored |
| Metric alert `critical` / `warning` / `resolved` (`metric_alert`) | an incident that opens, escalates and resolves with the alert |
| Error (`error`) | an incident per Sentry issue |
| The legacy **WebHooks** plugin | the same as an issue alert |

Sentry `fatal` and `error` levels are critical, `warning` is a warning, and anything else is
information. Sample Sentry payloads (from Sentry's documentation) are in `test-payloads/` too:

```bash
curl -X POST -H "Content-Type: application/json" -H "Sentry-Hook-Resource: event_alert" \
  --data @test-payloads/sentry-event-alert.json "$TEAMCHAT_WEBHOOK_URL"
```

TeamChat doesn't check Sentry's `Sentry-Hook-Signature` header: the secret in the webhook URL is what
authenticates the request.
