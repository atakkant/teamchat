// The Linux server agent, run for real with stand-ins for systemctl, journalctl, docker and curl.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const AGENT = join(import.meta.dirname, "..", "public", "agent", "teamchat-agent.sh");
const STUBS = {
  systemctl: `[ "$1" = is-active ] && echo failed; exit 0`,
  journalctl: `echo "order 42 for jane@example.com failed"`,
  docker: `case "$1" in ps) echo "web running Up 2 minutes (unhealthy)";; logs) echo "login by jane@example.com";; inspect) echo exited;; esac`,
  curl: `cat >/dev/null; while [ $# -gt 0 ]; do [ "$1" = --data-binary ] && printf '%s\\n' "$2" >> "$OUT"; shift; done`,
};

function runAgent(settings) {
  const dir = mkdtempSync(join(tmpdir(), "teamchat-agent-"));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, "conf"), `HEARTBEAT_URL=http://x/beat\nWEBHOOK_URL=http://x/hook\nSERVER_NAME=s1\nSERVICES=shop\nCONTAINERS=db\n${settings}\n`);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEAMCHAT_AGENT_CONF: join(dir, "conf"), STATE_DIR: join(dir, "state"), OUT: join(dir, "out") };
  execFileSync("bash", [AGENT], { env, stdio: "pipe" });
  const out = existsSync(env.OUT) ? readFileSync(env.OUT, "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  return Object.fromEntries(out.trim().split("\n").map((l) => JSON.parse(l)).map((a) => [a.key, a]));
}

const linux = { skip: process.platform !== "linux" && "the agent is for Linux" };

test("by default, alerts include the last log lines", linux, () => {
  const a = runAgent("");
  assert.match(a["s1:service:shop"].text, /jane@example\.com/);
  assert.match(a["s1:container:web"].text, /jane@example\.com/);
  assert.match(a["s1:container:db"].text, /jane@example\.com/);
});

test("SEND_LOGS=no still reports every problem, but no log line leaves the server", linux, () => {
  for (const setting of ["SEND_LOGS=no", "SEND_LOGS=No", "SEND_LOGS=yess"]) {
    const a = runAgent(setting);
    assert.equal(a["s1:service:shop"].severity, "critical");
    assert.equal(a["s1:service:shop"].text, "To see why, run on the server: journalctl -u shop -n 50");
    assert.equal(a["s1:container:web"].text, "To see why, run on the server: docker logs --tail 50 web");
    assert.ok(a["s1:container:db"]);
    assert.ok(!JSON.stringify(a).includes("jane"), setting);
  }
});
