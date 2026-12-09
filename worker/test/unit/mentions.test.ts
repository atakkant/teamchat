import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionedNames } from "../../src/notify";

const members = ["Mia Chen", "Mia", "Olga Petrova", "bob"];
const found = (text: string) => [...mentionedNames(text, members)].sort();

test("names with spaces can be mentioned, with or without the space", () => {
  assert.deepEqual(found("Thanks @Mia Chen, looks good"), ["mia chen"]);
  assert.deepEqual(found("@miachen ping"), ["mia chen"]);
  assert.deepEqual(found("@Olga Petrova and @bob"), ["bob", "olga petrova"]);
});

test("the longest matching name wins", () => {
  assert.deepEqual(found("@Mia Chen"), ["mia chen"]);
  assert.deepEqual(found("@Mia can you check?"), ["mia"]);
});

test("partial words and e-mail addresses are not mentions", () => {
  assert.deepEqual(found("@Miach is not anyone"), []);
  assert.deepEqual(found("mail bob@example.com"), []);
  assert.deepEqual(found("(@bob) and @bob's"), ["bob"]);
});
