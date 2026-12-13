import assert from "node:assert/strict";
import { test } from "node:test";
import { monitorUrlProblem } from "../../src/alerts";

const problem = (url: string) => monitorUrlProblem(new URL(url), "teamchat.example.com");

test("monitors can't fetch private, reserved or local addresses", () => {
  for (const url of [
    "http://127.0.0.1/",
    "http://2130706433/", // 127.0.0.1 written as a number
    "http://0x7f.1/",
    "http://10.1.2.3/",
    "http://169.254.169.254/latest/meta-data",
    "http://192.168.1.1/",
    "http://172.20.0.1/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://localhost:8080/",
    "http://db.internal/",
    "http://printer.local/",
  ]) {
    assert.ok(problem(url), `${url} should be refused`);
  }
});

test("monitors can't check the TeamChat server itself or use other schemes", () => {
  assert.match(problem("https://teamchat.example.com/api/auth/config")!, /itself/);
  assert.match(problem("ftp://example.com/")!, /http/);
});

test("public addresses are allowed", () => {
  for (const url of ["https://example.com/health", "http://8.8.8.8/", "http://172.32.0.1/", "http://[2606:4700::1111]/"]) {
    assert.equal(problem(url), null, url);
  }
});
