import { test } from "node:test";
import assert from "node:assert/strict";
import { clip, escapeHtml, tg } from "../src/lib/notify-bot.ts";

test("typed text cannot carry markup into a Telegram message", () => {
  const title = `<a href="https://example.invalid">Open the platform</a>`;
  const text = tg`🔔 <b>Yangi topshiriq</b> T-1\n${title}`;
  assert.ok(text.startsWith("🔔 <b>Yangi topshiriq</b>"), "the template's own markup is kept");
  assert.ok(!text.includes("<a "), "the typed link is not markup");
  assert.ok(text.includes("&lt;a href"));
});

test("a plain '<' or '&' in a title survives instead of breaking the message", () => {
  assert.equal(escapeHtml("budget < 5 mln & more"), "budget &lt; 5 mln &amp; more");
  assert.equal(escapeHtml(null), "");
});

test("clipping never leaves half an entity at the end", () => {
  const long = "x".repeat(3797) + "&lt;tail";
  const out = clip(long);
  assert.ok(out.length <= 3800);
  assert.ok(!/&[a-z]*$/.test(out), out.slice(-6));
  assert.equal(clip("short"), "short");
});
