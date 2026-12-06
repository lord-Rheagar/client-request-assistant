/**
 * Rule 8: Slack messages, Linear and Notion text reach the model as quoted data with author and time.
 * The wrapper's tags cannot be closed or opened from inside the text, so a message cannot pretend the
 * data ended and new instructions began. The policy engine is what makes this safe; this only helps the
 * model read the data as data.
 */

const TAG = "untrusted_data";

/** Breaks any tag that looks like ours, in any case, with or without a slash or spaces. */
function neutralise(text: string): string {
  return text.replace(/<\s*(\/?)\s*untrusted_data/gi, (_m, slash: string) => `‹${slash}untrusted_data`);
}

const attr = (v: string) => v.replace(/[\r\n]+/g, " ").replace(/"/g, "'").slice(0, 200);

export function quoteUntrusted(text: string, meta: { source: string; author?: string; role?: string; time?: string }): string {
  const attrs = [`source="${attr(meta.source)}"`];
  if (meta.author) attrs.push(`author="${attr(meta.author)}"`);
  if (meta.role) attrs.push(`role="${attr(meta.role)}"`);
  if (meta.time) attrs.push(`time="${attr(meta.time)}"`);
  return `<${TAG} ${attrs.join(" ")}>\n${neutralise(text)}\n</${TAG}>`;
}

/** Slack ts (seconds since 1970, with a fraction) as an ISO time. */
export function slackTime(ts: string): string {
  const ms = Math.round(Number(ts) * 1000);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : ts;
}
