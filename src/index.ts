/**
 * npm start: run the assistant.
 * Message in a configured channel -> agent (read tools, OpenRouter) -> rules -> card in the PM's DMs.
 * Approve runs the actions through the executor; every step is in the audit log (npm run show-log).
 */
import { makeAgentRunner } from "./agent/runner.ts";
import { loadConfig } from "./config/config.ts";
import { checkEnv, loadDotEnv } from "./config/env.ts";
import { isFailure } from "./config/types.ts";
import { linearWriter } from "./executor/linear.ts";
import { serviceChecks } from "./scheduler/scheduler.ts";
import { realHttp } from "./seed/http.ts";
import { formatReport } from "./setup/report.ts";
import { startSlackApp } from "./slack/app.ts";
import { Store } from "./store/store.ts";

const log = (msg: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));

const dotenv = loadDotEnv();
const { findings: envFindings, env } = checkEnv(process.env);
const { findings: configFindings, config } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
const startup = [...(dotenv ? [dotenv] : []), ...envFindings, ...configFindings];
const needed = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "LINEAR_API_KEY", "NOTION_TOKEN", "OPENROUTER_API_KEY", "OPENROUTER_MODEL"] as const;

if (startup.some(isFailure) || !config || needed.some((k) => !env[k])) {
  console.error(formatReport(startup));
  console.error("\nFix the items above (npm run check-setup shows the same list), then run npm start again.");
  process.exit(1);
}

console.log(
  "Client Request Assistant: prototype, tested on synthetic data only. Use throwaway workspaces.\n",
);

const store = new Store(env.DATABASE_PATH ?? "data/assistant.db");
const running = await startSlackApp({
  botToken: env.SLACK_BOT_TOKEN!,
  appToken: env.SLACK_APP_TOKEN!,
  config,
  store,
  log,
  agent: makeAgentRunner({
    http: realHttp,
    config,
    slackBotToken: env.SLACK_BOT_TOKEN!,
    linearApiKey: env.LINEAR_API_KEY!,
    notionToken: env.NOTION_TOKEN!,
    openRouter: { apiKey: env.OPENROUTER_API_KEY!, model: env.OPENROUTER_MODEL!, referer: env.OPENROUTER_REFERER, title: env.OPENROUTER_TITLE },
    log,
  }),
  linear: linearWriter(realHttp, env.LINEAR_API_KEY!),
  healthChecks: serviceChecks(realHttp, {
    slackBotToken: env.SLACK_BOT_TOKEN!,
    linearApiKey: env.LINEAR_API_KEY!,
    notionToken: env.NOTION_TOKEN!,
    openRouterKey: env.OPENROUTER_API_KEY!,
  }),
  reminderEverySeconds: Number(process.env.REMINDER_CHECK_SECONDS) || 60,
  heartbeatEveryMinutes: Number(process.env.HEARTBEAT_MINUTES) || 5,
  acceptSyntheticPersonas: process.env.DEMO_PERSONAS === "1",
});

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  log("stopping");
  await running.stop();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
