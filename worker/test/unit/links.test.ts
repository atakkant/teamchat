import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: the web client is plain JavaScript without types
import { linkify } from "../../public/markdown.js";

const a = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;

test("a web address in an alert can be clicked", () => {
  assert.equal(linkify("What to do: https://example.com/runbooks/disk.md"), `What to do: ${a("https://example.com/runbooks/disk.md")}`);
  assert.equal(linkify("http://a.example/x and https://b.example/y"), `${a("http://a.example/x")} and ${a("https://b.example/y")}`);
});

test("the address ends where the sentence, the quote or the JSON goes on", () => {
  for (const [before, after] of [["See ", "."], ["(", ")"], ['{"url":"', '","n":1}'], ["'", "'"], ["", ", then"], ["<", ">"], ["", "\\n"], ["\u001b[31m", "\u001b[0m"]]) {
    const shown: string = linkify(`${before}https://example.com/a?b=1${after}`);
    assert.ok(shown.includes(a("https://example.com/a?b=1")), shown);
  }
  assert.ok(linkify("https://example.com/?a=1&b=2").includes('href="https://example.com/?a=1&amp;b=2"'));
});

test("everything else stays exactly as it was sent", () => {
  assert.equal(linkify("rm *.tmp failed in _build_ for @web\n**2 errors**"), "rm *.tmp failed in _build_ for @web\n**2 errors**");
  assert.equal(linkify(""), "");
  assert.equal(linkify(undefined), "");
});

test("an alert can't bring its own markup, scripts or a link that hides where it goes", () => {
  assert.equal(linkify(`<img src=x onerror="alert(1)">`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  assert.equal(linkify(`https://example.com/"onmouseover="alert(1)`), `${a("https://example.com/")}&quot;onmouseover=&quot;alert(1)`);
  for (const text of ["javascript:alert(1)", "data:text/html,x", "https://", "http://[bad"]) assert.ok(!linkify(text).includes("<a "), text);
  assert.equal(
    linkify("[https://bank.example/](https://evil.example/)"),
    `[${a("https://bank.example/")}](${a("https://evil.example/")})`,
  );
  assert.ok(!linkify("https://example.com/\u202Egpj.exe").includes("\u202E</a>"));
});
