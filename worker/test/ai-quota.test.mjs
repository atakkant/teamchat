// AI quotas: per person per minute, per person per day, Claude per day, and per workspace per day.
// No AI keys are set here, so "replies" are the instant "isn't configured yet" message: no API is called.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { invitePerson, roomInWindow, signupOwner, sleep, startWorker } from "./helpers.mjs";

let w, a, b, sockA, sockB;
before(async () => {
  await roomInWindow(86400_000, 60_000); // the daily limits, for the whole file
  w = await startWorker({
    AI_LIMIT_PER_MINUTE: "2",
    AI_LIMIT_PER_DAY: "4",
    AI_LIMIT_CLAUDE_PER_DAY: "3",
    AI_LIMIT_WORKSPACE_PER_DAY: "5",
  });
  a = await signupOwner(w, "Ann");
  b = await invitePerson(w, a, "default", { name: "Ben" });
  sockA = await w.connect(a.token, "general");
  sockB = await w.connect(b.token, "general");
  await sockA.waitFor((f) => f.type === "history");
});
after(() => {
  sockA?.ws.close();
  sockB?.ws.close();
  w?.stop();
});

const aiStarts = (s) => s.frames.filter((f) => f.type === "ai_start").length;
const notices = (s) => s.frames.filter((f) => f.type === "message" && f.message.userId === "system").map((f) => f.message.text);
const nextMinute = () => w.sql(`DELETE FROM rate_limits WHERE key LIKE 'ai:user:%:min:%'`);

async function ask(sock, text) {
  const before = sock.frames.length;
  sock.send({ type: "send", text });
  // Wait for the person's own message to come back, then for the outcome: the AI starting a reply,
  // or a limit notice. (A fixed pause here was flaky on slower CI machines.)
  const after = (f) => sock.frames.indexOf(f) >= before;
  await sock.waitFor((f) => after(f) && f.type === "message" && f.message.text === text);
  await sock.waitFor((f) => after(f) && (f.type === "ai_start" || (f.type === "message" && f.message.userId === "system")));
  await sleep(100); // anything else arriving late would be a bug the assertions should catch
}

test("a person can ask a limited number of times per minute", async () => {
  await roomInWindow(60_000);
  await ask(sockA, "@claude one");
  await ask(sockA, "@claude two");
  assert.equal(aiStarts(sockA), 2);
  await ask(sockA, "@claude three");
  assert.equal(aiStarts(sockA), 2, "third request in the same minute gets no AI reply");
  assert.match(notices(sockA).at(-1), /5 times a minute|2 times a minute/);
});

test("the limit notice goes only to the person who asked, and isn't saved", async () => {
  assert.equal(notices(sockB).length, 0);
  const { messages } = await w.api("/api/channels/general/messages", { token: a.token });
  assert.ok(!messages.some((m) => m.userId === "system"));
});

test("Claude has its own, lower daily limit; other AIs are still available", async () => {
  nextMinute();
  await ask(sockA, "@claude three again");
  assert.equal(aiStarts(sockA), 3);
  await ask(sockA, "@claude four");
  assert.equal(aiStarts(sockA), 3);
  assert.match(notices(sockA).at(-1), /3 Claude requests for today/);
  await ask(sockA, "@gemini instead");
  assert.equal(aiStarts(sockA), 4, "a refused Claude request didn't use up the daily quota");
});

test("a person's daily limit covers all AI teammates", async () => {
  nextMinute();
  await ask(sockA, "@gemini again");
  assert.equal(aiStarts(sockA), 4);
  assert.match(notices(sockA).at(-1), /4 AI requests for today/);
});

test("the whole workspace has a daily limit, so many accounts can't add up to a big bill", async () => {
  const startB = aiStarts(sockB);
  await ask(sockB, "@gemini from ben");
  assert.equal(aiStarts(sockB) - startB, 1, "Ben's first request is the workspace's 5th");
  await ask(sockB, "@gemini again from ben");
  assert.equal(aiStarts(sockB) - startB, 1);
  assert.match(notices(sockB).at(-1), /This workspace has used its 5 AI requests/);
});

test("posting over HTTP returns the notice too", async () => {
  const r = await w.api("/api/channels/general/messages", { token: b.token, json: { text: "@llama hello" } });
  assert.equal(r.notices.length, 1);
});

test("alerts from webhooks never start the AI, even if they mention it", async () => {
  w.sql(`DELETE FROM rate_limits`);
  const { channel } = await w.api("/api/channels", { token: a.token, json: { name: "alerts" } });
  const sock = await w.connect(a.token, channel.id);
  const { url } = await w.api(`/api/channels/${channel.id}/webhooks`, { token: a.token, json: { name: "Prod" } });
  await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Down", text: "@claude please fix", severity: "critical" }) });
  await sock.waitFor((f) => f.type === "message" && f.message.alert);
  await sleep(500);
  assert.equal(aiStarts(sock), 0);
  sock.ws.close();
});
