// Starts a real `wrangler dev` (Worker + Durable Objects + D1 + Queues, all local) with an empty
// database for each test file, and gives tests small helpers to talk to it.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Rate limits count per clock window (this minute, this hour), so a test that fills one up fails if the
 * window ends halfway. Waits for the next window when less than `needMs` of this one is left.
 */
export async function roomInWindow(windowMs, needMs = 15_000) {
  const left = windowMs - (Date.now() % windowMs);
  if (left < needMs) await sleep(left + 50);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Removes line and block comments and trailing commas from JSONC, leaving strings alone.
function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * The real wrangler.jsonc minus the Workers AI binding: that binding always talks to Cloudflare,
 * even in local dev, so it would need an API token. Tests never call @llama.
 */
function testConfig() {
  const config = parseJsonc(readFileSync(join(WORKER_DIR, "wrangler.jsonc"), "utf8"));
  delete config.ai;
  delete config.$schema;
  const path = join(WORKER_DIR, ".wrangler-test.json");
  writeFileSync(path, JSON.stringify(config, null, 2));
  return path;
}

/** vars: extra Worker vars, e.g. { AI_LIMIT_PER_MINUTE: "2" } */
export async function startWorker(vars = {}) {
  const dir = mkdtempSync(join(tmpdir(), "teamchat-test-"));
  const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
  const config = testConfig();
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "teamchat", "--local", "--config", config, "--persist-to", dir], {
    cwd: WORKER_DIR,
    stdio: "pipe",
    env,
  });
  const port = await freePort();
  const varArgs = Object.entries({ JWT_SECRET: "test-secret-not-for-production", ...vars }).flatMap(([k, v]) => ["--var", `${k}:${v}`]);
  const proc = spawn(
    "npx",
    ["wrangler", "dev", "--config", config, "--port", String(port), "--ip", "127.0.0.1", "--persist-to", dir, "--test-scheduled", ...varArgs],
    { cwd: WORKER_DIR, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const r = await fetch(`${base}/api/auth/config`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null || Date.now() > deadline) {
      throw new Error(`wrangler dev didn't start:\n${log.slice(-3000)}`);
    }
    await sleep(500);
  }

  /** Calls the API. Throws on HTTP errors unless `raw: true`, which returns { status, data }. */
  async function api(path, { token, json, method, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (json !== undefined) h["Content-Type"] = "application/json";
    const res = await fetch(base + path, {
      method: method ?? (json !== undefined ? "POST" : "GET"),
      headers: h,
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (raw) return { status: res.status, data };
    if (!res.ok) throw new Error(`${method ?? "GET"} ${path} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  }

  /** Runs SQL against the local D1 database. */
  function sql(query) {
    const out = execFileSync(
      "npx",
      ["wrangler", "d1", "execute", "teamchat", "--local", "--config", config, "--persist-to", dir, "--json", "--command", query],
      { cwd: WORKER_DIR, stdio: "pipe", env },
    );
    return JSON.parse(out.toString())[0].results;
  }

  /** Opens a channel WebSocket the way clients do: ask for a one-minute ticket, then connect with it. */
  async function connect(token, channelId) {
    const { ticket } = await api(`/api/channels/${channelId}/ws-ticket`, { token, method: "POST" });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/channels/${channelId}/ws?ticket=${encodeURIComponent(ticket)}`);
    const frames = [];
    ws.onmessage = (e) => frames.push(JSON.parse(e.data));
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    const waitFor = async (pred, ms = 5000) => {
      const end = Date.now() + ms;
      for (;;) {
        const f = frames.find(pred);
        if (f) return f;
        if (Date.now() > end) throw new Error(`Timed out waiting for a frame. Got: ${JSON.stringify(frames.map((x) => x.type))}`);
        await sleep(50);
      }
    };
    const closed = new Promise((r) => (ws.onclose = (e) => r(e)));
    return { ws, frames, waitFor, closed, send: (frame) => ws.send(JSON.stringify(frame)) };
  }

  /** Tries a WebSocket handshake and returns the HTTP status (101 = accepted). */
  function wsHandshake(path) {
    return new Promise((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port,
        path,
        headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" },
      });
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        resolve(101);
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
  }

  /** Fires the Worker's cron handler once (monitors, heartbeats, reminders, cleanup). */
  async function tick() {
    await fetch(`${base}/__scheduled?cron=*+*+*+*+*`);
    await sleep(800);
  }

  function stop() {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }

  return { base, port, api, sql, connect, wsHandshake, tick, stop, persistDir: dir, configPath: config };
}

let counter = 0;
/** A unique email per call, so tests don't collide. */
export const email = (tag = "user") => `${tag}${Date.now()}${counter++}@example.com`;

/** Signs up the first account (the owner of the default workspace). */
export async function signupOwner(w, name = "Owner") {
  return w.api("/api/auth/signup", { json: { email: email("owner"), name, password: "password123" } });
}

/** Creates an invite in a workspace and signs a new person up with it. */
export async function invitePerson(w, admin, workspaceId, { name = "Person", role = "member" } = {}) {
  const { code } = await w.api(`/api/workspaces/${workspaceId}/invites`, { token: admin.token, json: { role } });
  return w.api("/api/auth/signup", { json: { email: email("p"), name, password: "password123", invite: code } });
}
