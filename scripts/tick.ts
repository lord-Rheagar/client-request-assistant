/**
 * npm run tick -- [--now 2026-12-09T09:30] [--reminders | --heartbeat]
 *
 * Runs the follow-through work once, the same code the app runs on a timer: due reminders, then the
 * connection heartbeat. Real DMs are sent to the PM. --now pretends it is that local time, to check a
 * reminder without waiting for its date. To see a heartbeat alert, break one key for one run, e.g.
 *   LINEAR_API_KEY=lin_api_invalid npm run tick -- --heartbeat
 * then run it again normally to see the all-clear. Values already set in the shell win over .env.
 */
import { WebClient } from "@slack/web-api";
import { loadConfig } from "../src/config/config.ts";
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { heartbeat, sendDueReminders, serviceChecks } from "../src/scheduler/scheduler.ts";
import { realHttp } from "../src/seed/http.ts";
import { slackApi } from "../src/slack/app.ts";
import { backfillRequests, type Deps } from "../src/slack/handlers.ts";
import { Store } from "../src/store/store.ts";

const args = process.argv.slice(2);
const ni = args.indexOf("--now");
const now = ni >= 0 ? new Date(args[ni + 1]!) : new Date();
if (Number.isNaN(now.getTime())) {
  console.error(`--now needs a date and time such as 2026-12-09T09:30 (local time).`);
  process.exit(1);
}
const only = args.includes("--reminders") ? "reminders" : args.includes("--heartbeat") ? "heartbeat" : null;

loadDotEnv();
const { env } = checkEnv(process.env);
const { config, findings } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
const keys = ["SLACK_BOT_TOKEN", "LINEAR_API_KEY", "NOTION_TOKEN", "OPENROUTER_API_KEY"] as const;
if (!config || keys.some((k) => !env[k])) {
  console.error(findings.map((f) => `${f.area} ${f.item}: ${f.message}`).join("\n") || `Missing in .env: ${keys.filter((k) => !env[k]).join(", ")}`);
  process.exit(1);
}

const store = new Store(env.DATABASE_PATH ?? "data/assistant.db");
const unused = () => {
  throw new Error("not used by tick");
};
const deps: Deps = {
  store,
  slack: slackApi(new WebClient(env.SLACK_BOT_TOKEN) as never),
  config,
  agent: unused,
  linear: new Proxy({}, { get: () => unused }) as Deps["linear"],
  botUserId: "",
  log: (msg, fields = {}) => console.log(`  ${msg} ${JSON.stringify(fields)}`),
};

console.log(`Client Request Assistant tick at ${now.toString()}`);
backfillRequests(deps);

if (only !== "heartbeat") {
  const r = await sendDueReminders(deps, now);
  console.log(`Reminders: ${r.sent.length} sent${r.sent.length ? ` (follow-ups ${r.sent.join(", ")})` : ""}, ${r.cancelled.length} cancelled.`);
}
if (only !== "reminders") {
  const checks = serviceChecks(realHttp, {
    slackBotToken: env.SLACK_BOT_TOKEN!,
    linearApiKey: env.LINEAR_API_KEY!,
    notionToken: env.NOTION_TOKEN!,
    openRouterKey: env.OPENROUTER_API_KEY!,
  });
  const r = await heartbeat(deps, checks, now);
  console.log(`Heartbeat: ${r.failing.length ? `failing ${r.failing.join(", ")}` : "all services answered"}; alerts sent: ${r.alerted.join(", ") || "none"}; all-clear sent: ${r.recovered.join(", ") || "none"}.`);
}
store.close();
