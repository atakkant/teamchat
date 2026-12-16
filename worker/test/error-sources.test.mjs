// Error sources: the copy-paste snippets in examples/error-reporting (run for real against the
// worker where possible), their sample payloads, and Sentry webhook payloads.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import { signupOwner, startWorker } from "./helpers.mjs";

const run = promisify(execFile);
const EX = join(import.meta.dirname, "..", "..", "examples", "error-reporting");
const payload = (name) => readFileSync(join(EX, "test-payloads", name), "utf8");

let w, owner, ch, hookUrl;
const incidents = () => w.api(`/api/channels/${ch}/incidents?status=all`, { token: owner.token }).then((r) => r.incidents);
const find = async (re) => (await incidents()).filter((i) => re.test(i.title));
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 150));
  }
}
const post = (body, headers = {}) => fetch(hookUrl, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

before(async () => {
  w = await startWorker();
  owner = await signupOwner(w, "Ops");
  ch = (await w.api("/api/channels", { token: owner.token, json: { name: "prod", kind: "private" } })).channel.id;
  hookUrl = (await w.api(`/api/channels/${ch}/webhooks`, { token: owner.token, json: { name: "App" } })).url;
});
after(() => w?.stop());

describe("snippets, run for real", () => {
  test("Node: reportError opens an incident; the same error with different numbers folds into it", async () => {
    const script = (n) => `
      const { reportError } = require(${JSON.stringify(join(EX, "node.js"))});
      function charge(user) { throw new TypeError("No card for user " + user); }
      try { charge(${n}); } catch (e) { reportError(e, { route: "POST /checkout" }).then((ok) => process.exit(ok ? 0 : 3)); }`;
    const env = { ...process.env, TEAMCHAT_WEBHOOK_URL: hookUrl, TEAMCHAT_SERVICE: "checkout-api" };
    await run("node", ["-e", script(41)], { env });
    await run("node", ["-e", script(42)], { env });
    const [inc] = await until(async () => {
      const list = await find(/checkout-api: TypeError: No card for user/);
      return list.length && list[0].alertCount === 2 ? list : null;
    });
    assert.equal(inc.severity, "critical");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.match(incident.timeline[0].text ?? JSON.stringify(incident.timeline[0]), /POST \/checkout/);
  });

  test("Node: throttles repeats in one process; installTeamChat reports an uncaught exception", async () => {
    const env = { ...process.env, TEAMCHAT_WEBHOOK_URL: hookUrl, TEAMCHAT_SERVICE: "worker" };
    const { stdout } = await run("node", ["-e", `
      const { reportError } = require(${JSON.stringify(join(EX, "node.js"))});
      (async () => { const e = new RangeError("boom"); console.log(await reportError(e), await reportError(e)); })();`], { env });
    assert.equal(stdout.trim(), "true false");
    const crash = await run("node", ["-e", `require(${JSON.stringify(join(EX, "node.js"))}).installTeamChat(); setTimeout(() => { throw new Error("crashed at startup"); }, 10);`], { env }).catch((e) => e);
    assert.equal(crash.code, 1);
    await until(async () => (await find(/worker: Error: crashed at startup/)).length === 1);
  });

  test("Python: install() reports an uncaught exception", async () => {
    const env = { ...process.env, TEAMCHAT_WEBHOOK_URL: hookUrl, TEAMCHAT_SERVICE: "billing" };
    const res = await run("python3", ["-I", "-c", `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("teamchat_errors", ${JSON.stringify(join(EX, "python.py"))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.install()
def handle(invoice): return invoice["customer_id"]
handle({})`], { env }).catch((e) => e);
    assert.equal(res.code, 1);
    const [inc] = await until(() => find(/billing: KeyError: 'customer_id'/).then((l) => (l.length ? l : null)));
    assert.equal(inc.severity, "critical");
  });

  test("Next.js: onRequestError reports a server error with its route", async () => {
    await run(
      "node",
      ["--import", "tsx", "-e", `
        import(${JSON.stringify(join(EX, "nextjs-instrumentation.ts"))}).then((m) =>
          m.onRequestError(Object.assign(new Error("Failed to fetch products (500)"), { digest: "123" }),
            { path: "/shop", method: "GET", headers: {} },
            { routerKind: "App Router", routePath: "/shop", routeType: "render" }))`],
      { env: { ...process.env, TEAMCHAT_WEBHOOK_URL: hookUrl }, cwd: join(import.meta.dirname, "..") },
    );
    const [inc] = await until(() => find(/Next\.js render error: Error: Failed to fetch products/).then((l) => (l.length ? l : null)));
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    assert.match(JSON.stringify(incident.timeline[0]), /Route: \/shop/);
  });

  test("Browser: window errors are sent as text/plain JSON (no CORS preflight) and become warnings", async () => {
    const listeners = {};
    const beacons = [];
    const ctx = {
      window: { addEventListener: (t, f) => (listeners[t] = f) },
      navigator: { userAgent: "test-browser", sendBeacon: (url, blob) => (beacons.push(blob.text().then((body) => fetch(url, { method: "POST", headers: { "Content-Type": blob.type }, body }))), true) },
      location: { href: "https://shop.example/cart?x=1" },
      Blob,
      fetch,
      Date,
      JSON,
      String,
    };
    const src = readFileSync(join(EX, "browser.js"), "utf8").replace("https://YOUR-TEAMCHAT/api/hooks/YOUR-BROWSER-WEBHOOK-SECRET", hookUrl);
    vm.runInNewContext(src, ctx);
    const err = new TypeError("cart.items is undefined");
    listeners.error({ error: err, message: err.message, filename: "https://shop.example/app.js", lineno: 3 });
    listeners.error({ error: err, message: err.message, filename: "https://shop.example/app.js", lineno: 3 }); // throttled
    listeners.unhandledrejection({ reason: new Error("payment API timed out") });
    listeners.error({ message: "" }); // a failed image load: ignored
    const sent = await Promise.all(beacons);
    assert.equal(sent.length, 2);
    for (const r of sent) assert.equal(r.status, 200);
    const [inc] = await until(() => find(/Browser error: TypeError: cart\.items is undefined/).then((l) => (l.length ? l : null)));
    assert.equal(inc.severity, "warning");
    assert.equal((await find(/Browser error: Error: payment API timed out/)).length, 1);
  });
});

describe("sample payloads", () => {
  for (const [file, re, severity] of [
    ["node.json", /^checkout-api: TypeError/, "critical"],
    ["nextjs-server.json", /^Next\.js render error/, "critical"],
    ["browser.json", /^Browser error: TypeError: cart\.items/, "warning"],
    ["python.json", /^billing-worker: KeyError/, "critical"],
  ]) {
    test(`${file} creates the expected incident`, async () => {
      const res = await post(payload(file));
      assert.equal(res.status, 200);
      const list = await find(re);
      assert.ok(list.some((i) => i.severity === severity && i.status === "open"));
    });
  }
});

describe("Sentry", () => {
  test("issue alert (event_alert): titled, linked, keyed by issue", async () => {
    const res = await post(payload("sentry-event-alert.json"), { "Sentry-Hook-Resource": "event_alert" });
    assert.equal(res.status, 200);
    const [inc] = await find(/^Sentry: ReferenceError: heck is not defined/);
    assert.equal(inc.severity, "critical");
    const { incident } = await w.api(`/api/incidents/${inc.id}`, { token: owner.token });
    const first = JSON.stringify(incident.timeline[0]);
    assert.match(first, /Alert rule: Very Important Alert!/);
    assert.match(first, /Open in Sentry: https:\/\/sentry\.io\/organizations\/test-org\/issues\/1117540176/);
    assert.equal(w.sql(`SELECT group_key FROM incidents WHERE id = '${inc.id}'`)[0].group_key, "sentry:issue:1117540176");
  });

  test("issue created, then resolved in Sentry, resolves the incident; assigned is ignored", async () => {
    await post(payload("sentry-issue-created.json"), { "Sentry-Hook-Resource": "issue" });
    const [inc] = await find(/^Sentry: Error generated with event_id/);
    assert.equal(inc.status, "open");
    assert.equal(inc.severity, "critical"); // level fatal
    const assigned = JSON.parse(payload("sentry-issue-created.json"));
    assigned.action = "assigned";
    const r = await (await post(JSON.stringify(assigned), { "Sentry-Hook-Resource": "issue" })).json();
    assert.match(r.ignored, /assigned/);
    await post(payload("sentry-issue-resolved.json"), { "Sentry-Hook-Resource": "issue" });
    assert.equal((await find(/^Sentry: Error generated with event_id/))[0].status, "resolved");
  });

  test("metric alert critical then resolved; installation events are ignored", async () => {
    const body = JSON.parse(payload("sentry-metric-alert-critical.json"));
    await post(JSON.stringify(body), { "Sentry-Hook-Resource": "metric_alert" });
    const [inc] = await find(/^Sentry: Too many errors/);
    assert.equal(inc.severity, "critical");
    body.action = "resolved";
    body.data.description_title = "Resolved: Too many errors";
    await post(JSON.stringify(body), { "Sentry-Hook-Resource": "metric_alert" });
    assert.equal((await find(/^Sentry: Too many errors/))[0].status, "resolved");
    const r = await (await post(JSON.stringify({ action: "created", data: { installation: {} } }), { "Sentry-Hook-Resource": "installation" })).json();
    assert.ok(r.ignored);
  });

  test("legacy WebHooks plugin payload", async () => {
    await post(payload("sentry-legacy-webhook.json"));
    const [inc] = await find(/^Sentry: PaymentError: card declined/);
    assert.equal(inc.severity, "critical");
    assert.equal(w.sql(`SELECT group_key FROM incidents WHERE id = '${inc.id}'`)[0].group_key, "sentry:issue:4170982431");
  });

  test("plain text that isn't an alert object still posts as text", async () => {
    const res = await fetch(hookUrl, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{not json} deploy finished" });
    assert.equal((await res.json()).severity, "info");
  });
});
