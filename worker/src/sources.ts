import type { Severity } from "./types";

/**
 * Recognises payloads from error trackers so they become useful incidents (a real title, the
 * issue as the dedup key, a link back) instead of a generic JSON alert.
 *
 * Sentry, integration platform webhooks (an internal integration with webhooks or alert actions):
 * the Sentry-Hook-Resource header says what it is. `event_alert` (issue alert rules), `issue`
 * (created / resolved / unresolved; assigned and archived are ignored), `metric_alert` (critical,
 * warning, resolved) and `error`. Also Sentry's legacy WebHooks plugin, recognised by its shape.
 */

type Json = Record<string, unknown>;
export interface SourceAlert {
  severity: Severity;
  title: string;
  text: string;
  key: string | null;
  ignore?: string; // a recognised event that shouldn't post anything (the reason)
}

const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** Sentry levels: fatal and error page, warning warns, the rest is information. */
function sentrySeverity(level: unknown): Severity {
  const l = s(level).toLowerCase();
  if (l === "fatal" || l === "error") return "critical";
  if (l === "warning") return "warning";
  return "info";
}

function lines(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join("\n");
}

/** The top in-app frames of a Sentry event's exception, most recent first. */
function sentryFrames(event: Json): string {
  const values = (obj(event.exception).values as Json[] | undefined) ?? [];
  const last = values[values.length - 1];
  const frames = ((obj(last?.stacktrace).frames as Json[] | undefined) ?? []).slice().reverse();
  const inApp = frames.filter((f) => f.in_app);
  return (inApp.length ? inApp : frames)
    .slice(0, 5)
    .map((f) => `  at ${s(f.function) || "?"} (${s(f.filename) || s(f.abs_path) || "?"}:${s(f.lineno)}${f.colno ? `:${s(f.colno)}` : ""})`)
    .join("\n");
}

function sentryEvent(event: Json, extra: string | null): SourceAlert {
  const issueId = s(event.issue_id);
  const tags = Object.fromEntries(((event.tags as [string, string][] | undefined) ?? []).filter(Array.isArray));
  const frames = sentryFrames(event);
  return {
    severity: sentrySeverity(event.level),
    title: `Sentry: ${s(event.title) || s(event.message) || "Error"}`.slice(0, 200),
    text: lines(
      extra,
      s(event.culprit) && `In ${s(event.culprit)}`,
      tags.environment && `Environment: ${tags.environment}`,
      s(event.release) && `Release: ${s(event.release)}`,
      frames && `Stack:\n${frames}`,
      s(event.web_url) && `Open in Sentry: ${s(event.web_url)}`,
    ),
    key: issueId ? `sentry:issue:${issueId}` : null,
  };
}

export function parseSentry(resource: string | null, body: Json): SourceAlert | null {
  const data = obj(body.data);
  const action = s(body.action);
  switch (resource) {
    case "event_alert":
      return sentryEvent(obj(data.event), s(data.triggered_rule) ? `Alert rule: ${s(data.triggered_rule)}` : null);
    case "error":
      return sentryEvent(obj(data.error), null);
    case "issue": {
      const issue = obj(data.issue);
      const key = s(issue.id) ? `sentry:issue:${s(issue.id)}` : null;
      const title = `Sentry: ${s(issue.title) || "Issue"}`.slice(0, 200);
      const link = s(issue.permalink) || s(issue.web_url);
      if (action === "resolved") return { severity: "resolved", title, text: link ? `Resolved in Sentry: ${link}` : "", key };
      if (action !== "created" && action !== "unresolved") return { severity: "info", title, text: "", key, ignore: `issue ${action || "update"}` };
      return {
        severity: sentrySeverity(issue.level),
        title,
        text: lines(
          s(issue.shortId) && `${s(issue.shortId)}${action === "unresolved" ? " (regressed)" : " (new issue)"}`,
          s(issue.culprit) && `In ${s(issue.culprit)}`,
          s(issue.count) && `${s(issue.count)} events, ${s(issue.userCount) || "0"} users`,
          link && `Open in Sentry: ${link}`,
        ),
        key,
      };
    }
    case "metric_alert": {
      const alert = obj(data.metric_alert);
      const id = s(alert.id) || s(obj(alert.alert_rule).id);
      const severity: Severity = action === "resolved" ? "resolved" : action === "warning" ? "warning" : "critical";
      return {
        severity,
        title: `Sentry: ${(s(data.description_title) || s(alert.title) || "Metric alert").replace(/^(Resolved|Critical|Warning):\s*/i, "")}`.slice(0, 200),
        text: lines(s(data.description_text).replace(/\\n/g, "\n"), s(data.web_url) && `Open in Sentry: ${s(data.web_url)}`),
        key: id ? `sentry:metric:${id}` : null,
      };
    }
  }
  if (resource) return { severity: "info", title: "Sentry", text: "", key: null, ignore: `${resource} events aren't alerts` };
  // Legacy WebHooks plugin: { project_name, culprit, level, message, url, event, triggering_rules }
  if (typeof body.project_name === "string" && "culprit" in body && "level" in body && typeof body.url === "string") {
    const event = obj(body.event);
    const groupId = s(body.id) || s(event.issue_id);
    return {
      severity: sentrySeverity(body.level),
      title: `Sentry: ${s(event.title) || s(body.message) || "Error"}`.slice(0, 200),
      text: lines(
        `Project: ${s(body.project_name)}`,
        s(body.culprit) && `In ${s(body.culprit)}`,
        Array.isArray(body.triggering_rules) && body.triggering_rules.length > 0 && `Alert rule: ${(body.triggering_rules as unknown[]).map(s).join(", ")}`,
        `Open in Sentry: ${s(body.url)}`,
      ),
      key: groupId ? `sentry:issue:${groupId}` : null,
    };
  }
  return null;
}
