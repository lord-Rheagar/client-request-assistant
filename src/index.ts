/**
 * npm start: run the assistant (phase 2: Slack skeleton).
 * Message in a configured channel -> card in the PM's DMs. Buttons are logged; nothing is sent or changed.
 */
import { loadConfig } from "./config/config.ts";
import { checkEnv, loadDotEnv } from "./config/env.ts";
import { isFailure } from "./config/types.ts";
import { formatReport } from "./setup/report.ts";
import { startSlackApp } from "./slack/app.ts";
import { Store } from "./store/store.ts";

const log = (msg: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));

const dotenv = loadDotEnv();
const { findings: envFindings, env } = checkEnv(process.env);
const { findings: configFindings, config } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
// Phase 2 does not call the model yet, so a missing OpenRouter setting is a warning for now.
const phase2Env = envFindings.map((f) =>
  f.item.startsWith("OPENROUTER_") && f.status === "missing"
    ? { ...f, status: "warning" as const, message: `${f.message} Not needed until the agent loop (phase 4).` }
    : f,
);
const startup = [...(dotenv ? [dotenv] : []), ...phase2Env, ...configFindings];

if (startup.some(isFailure) || !config || !env.SLACK_BOT_TOKEN || !env.SLACK_APP_TOKEN) {
  console.error(formatReport(startup));
  console.error("\nFix the items above (npm run check-setup shows the same list), then run npm start again.");
  process.exit(1);
}

console.log(
  "Client Request Assistant: prototype, tested on synthetic data only. Use throwaway workspaces.\n",
);

const store = new Store(env.DATABASE_PATH ?? "data/assistant.db");
const running = await startSlackApp({
  botToken: env.SLACK_BOT_TOKEN,
  appToken: env.SLACK_APP_TOKEN,
  config,
  store,
  log,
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
