// TeamChat error reporting for Node.js (Express, Fastify, plain Node). No dependencies.
// Copy this file into your project and set TEAMCHAT_WEBHOOK_URL (a webhook URL from
// TeamChat: channel ⚙ → Incoming webhooks). Keep that URL secret: anyone with it can post alerts.
//
//   const { reportError, installTeamChat } = require("./teamchat-errors");
//   installTeamChat();                        // uncaught exceptions and unhandled rejections
//   app.use(teamchatExpress);                 // Express: add after your routes (see below)
//
// The same error reported again folds into the open incident (same key), and this file sends at
// most one report per error per minute and 20 a minute in total, so an error storm is one push.
"use strict";

const WEBHOOK = process.env.TEAMCHAT_WEBHOOK_URL;
const SERVICE = process.env.TEAMCHAT_SERVICE || process.env.npm_package_name || "node app";
const sent = new Map(); // key -> last sent time
let windowStart = 0;
let windowCount = 0;

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** The error's identity: its type, its message without numbers and ids, and where it was thrown. */
function errorKey(err) {
  const frame = (String(err.stack || "").split("\n").find((l) => /^\s+at /.test(l)) || "").trim().replace(/:\d+(:\d+)?\)?$/, "");
  const message = String(err.message || "").replace(/\b[0-9a-f]{8,}\b|\d+/gi, "#");
  return `err:${hash(`${err.name}|${message}|${frame}`)}`;
}

/**
 * Reports one error. `context` can add things like { route: "/checkout", userId: 42 } (don't put
 * secrets in it). `severity` is "critical" (pages you), "warning" or "info".
 */
async function reportError(err, context = {}, severity = "critical") {
  if (!WEBHOOK) return false;
  if (!(err instanceof Error)) err = new Error(typeof err === "string" ? err : JSON.stringify(err));
  const key = errorKey(err);
  const now = Date.now();
  if (now - (sent.get(key) || 0) < 60_000) return false;
  if (now - windowStart > 60_000) {
    windowStart = now;
    windowCount = 0;
  }
  if (++windowCount > 20) return false;
  sent.set(key, now);
  if (sent.size > 500) sent.delete(sent.keys().next().value);

  const stack = String(err.stack || "").split("\n").slice(0, 25).join("\n");
  const ctx = Object.entries(context).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
  try {
    const res = await fetch(WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: `${SERVICE}: ${err.name}: ${err.message}`.slice(0, 200),
        text: [ctx, stack].filter(Boolean).join("\n\n"),
        severity,
        key,
        source: "teamchat-snippet",
        runtime: `node ${process.version}`,
        error: { name: err.name, message: err.message, stack },
        context,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false; // never let error reporting throw
  }
}

/** Uncaught exceptions and unhandled promise rejections. Exits after an uncaught exception, as Node would. */
function installTeamChat() {
  process.on("unhandledRejection", (reason) => {
    reportError(reason, { kind: "unhandledRejection" });
  });
  process.on("uncaughtException", (err) => {
    console.error(err);
    reportError(err, { kind: "uncaughtException" }).finally(() => process.exit(1));
  });
}

/** Express error middleware: `app.use(teamchatExpress)` after your routes. Reports 5xx errors. */
function teamchatExpress(err, req, res, next) {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) reportError(err, { route: `${req.method} ${req.route ? req.route.path : req.path}` });
  next(err);
}

module.exports = { reportError, installTeamChat, teamchatExpress, errorKey };
