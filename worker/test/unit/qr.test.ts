import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
// @ts-ignore: plain JavaScript for the browser
import { qrMatrix } from "../../public/qr.js";

const draw = (text: string) => (qrMatrix(text) as boolean[][]).map((r) => r.map((on) => (on ? 1 : 0)).join("")).join("\n");

test("sizes follow the length, and too much text is an error", () => {
  assert.equal(qrMatrix("a").length, 21); // version 1
  assert.equal(qrMatrix("a".repeat(520)).length, 77); // version 15
  assert.throws(() => qrMatrix("a".repeat(521)), /Too long/);
});

test("the drawing hasn't changed since a QR code reader checked it", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
  assert.deepEqual(["otpauth://totp/TeamChat:ops%40example.com?secret=ABC", "x".repeat(300)].map((t) => sha(draw(t))), ["47678f559ff813fd", "d7800c87eac801b0"]);
});
