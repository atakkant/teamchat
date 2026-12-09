import assert from "node:assert/strict";
import { test } from "node:test";
import { isAIUser, mentionedAgents } from "../../src/ai";
import type { Env } from "../../src/types";

const env = { AI_NAME: "Claude" } as Env;
const names = (text: string) => mentionedAgents(text, env).map((a) => a.name);

test("mentions pick the right AI teammates", () => {
  assert.deepEqual(names("@claude what is this?"), ["Claude"]);
  assert.deepEqual(names("@ai help"), ["Claude"]);
  assert.deepEqual(names("@gemini and @llama, compare"), ["Gemini", "Llama"]);
  assert.deepEqual(names("hey @GEMINI"), ["Gemini"]);
});

test("e-mail addresses and partial words are not mentions", () => {
  assert.deepEqual(names("mail me at bob@gemini.com"), []);
  assert.deepEqual(names("@claudette is a person"), []);
  assert.deepEqual(names("no mention here"), []);
});

test("AI user ids", () => {
  assert.equal(isAIUser("ai"), true);
  assert.equal(isAIUser("ai:gemini"), true);
  assert.equal(isAIUser("bot:hook:1"), false);
  assert.equal(isAIUser("system"), false);
});
