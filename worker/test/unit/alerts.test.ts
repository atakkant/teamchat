import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAlertPayload } from "../../src/alerts";

test("plain JSON alert", () => {
  const a = parseAlertPayload("application/json", JSON.stringify({ title: "DB down", text: "refused", severity: "critical", key: "db" }));
  assert.equal(a.title, "DB down");
  assert.equal(a.severity, "critical");
  assert.equal(a.key, "db");
});

test("plain text body becomes the alert text", () => {
  const a = parseAlertPayload("text/plain", "disk almost full");
  assert.equal(a.text, "disk almost full");
});

test("Alertmanager payload: firing is critical, resolved is resolved, groupKey dedupes", () => {
  const firing = parseAlertPayload(
    "application/json",
    JSON.stringify({ status: "firing", groupKey: "g1", commonLabels: { alertname: "HighCPU" }, alerts: [{ status: "firing", labels: { alertname: "HighCPU" }, annotations: { summary: "CPU 95%" } }] }),
  );
  assert.equal(firing.severity, "critical");
  assert.equal(firing.key, "g1");
  const resolved = parseAlertPayload(
    "application/json",
    JSON.stringify({ status: "resolved", groupKey: "g1", commonLabels: { alertname: "HighCPU" }, alerts: [{ status: "resolved", labels: { alertname: "HighCPU" } }] }),
  );
  assert.equal(resolved.severity, "resolved");
  assert.equal(resolved.key, "g1");
});
