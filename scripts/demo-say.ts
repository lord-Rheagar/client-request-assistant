/**
 * npm run demo-say -- <scenario>                     post a scripted scenario message
 * npm run demo-say -- <persona> "message text"       post any message as a synthetic persona
 * npm run demo-say -- --list                         list the scenarios
 * Add --thread <ts> to reply in a thread.
 *
 * Posts only to the synthetic channel in your config, under a name like "Dana (client, synthetic)".
 * Run npm start with DEMO_PERSONAS=1 in another terminal to watch the assistant react.
 */
import { loadConfig } from "../src/config/config.ts";
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { SCENARIOS, sayParams } from "../src/demo/say.ts";

const args = process.argv.slice(2);
if (args.includes("--list") || args.length === 0) {
  for (const [k, v] of Object.entries(SCENARIOS)) console.log(`${k.padEnd(17)} ${v.note}\n${" ".repeat(18)}${v.as}: "${v.text}"`);
  process.exit(0);
}

const ti = args.indexOf("--thread");
const threadTs = ti >= 0 ? args[ti + 1] : undefined;
const rest = args.filter((_, i) => i !== ti && i !== ti + 1 || ti < 0);
const [first, ...words] = rest;

loadDotEnv();
const { env } = checkEnv(process.env);
const { config } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
const channel = config?.engagements[0]?.slack_channel_id;
if (!channel || !env.SLACK_BOT_TOKEN) {
  console.error("Needs SLACK_BOT_TOKEN in .env and a loadable config.yaml (npm run check-setup).");
  process.exit(1);
}

const scenario = first ? SCENARIOS[first] : undefined;
const params = scenario
  ? sayParams({ channel, persona: scenario.as, text: scenario.text, threadTs })
  : sayParams({ channel, persona: first ?? "", text: words.join(" "), threadTs });

const res = await fetch("https://slack.com/api/chat.postMessage", {
  method: "POST",
  headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params as unknown as Record<string, string>),
});
const body = (await res.json()) as { ok: boolean; error?: string; ts?: string };
if (!body.ok) {
  console.error(`Slack refused the post: ${body.error}`);
  process.exit(1);
}
console.log(`Posted as ${params.username} (ts ${body.ts}).`);
