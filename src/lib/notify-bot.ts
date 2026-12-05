/**
 * Fire-and-forget push to the Telegram bot's /notify webhook, so a task assigned
 * in the web UI also pings the assignee in Telegram. No-op unless BOT_NOTIFY_URL
 * is configured (e.g. http://127.0.0.1:8080/notify), so the platform runs fine
 * with the bot offline.
 */
export function notifyBot(toPid: number, text: string): void {
  const url = process.env.BOT_NOTIFY_URL;
  if (!url) return;
  const secret = process.env.BOT_NOTIFY_SECRET;

  void fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret ? { "X-Notify-Secret": secret } : {}),
    },
    body: JSON.stringify({ to_pid: toPid, text }),
  }).catch(() => {
    /* bot offline or unreachable — the web UI already reflects the change */
  });
}

/**
 * The bot sends with Telegram's HTML parse mode, so every piece of text a
 * person typed — a task title, a return reason, a name — must be escaped
 * before it reaches it. Unescaped, a title could carry a link dressed up as
 * the platform's own message, and a plain "<" made Telegram reject the
 * message outright, losing the notification without a trace.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Template tag for bot messages: the literal parts are trusted markup (`<b>`),
 * every `${value}` is escaped. Writing a message any other way is how the
 * escaping gets forgotten.
 */
export function tg(strings: TemplateStringsArray, ...values: unknown[]): string {
  return strings.reduce(
    (out, part, index) => out + part + (index < values.length ? escapeHtml(values[index]) : ""),
    "",
  );
}

/**
 * Cuts a message to Telegram's limit without leaving half an entity
 * (`&am`) at the end, which the HTML parser would refuse.
 */
export function clip(text: string, max = 3800): string {
  return text.length <= max ? text : text.slice(0, max).replace(/&[a-z0-9#]*$/i, "");
}
