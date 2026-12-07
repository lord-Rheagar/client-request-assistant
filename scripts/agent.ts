/**
 * npm run agent -- <scenario>                 run the agent on a scripted scenario message (see npm run demo-say -- --list)
 * npm run agent -- <persona> "message text"   run it on any message, as if that roster member posted it
 * npm run agent -- --ts <slack ts>            run it on a message already in the engagement's channel
 * Add --json to print the full proposal and policy decision.
 *
 * Phase 4's terminal check: the real loop, model and read tools, on your synthetic workspaces.
 * Nothing is written anywhere: the model only reads, and this script applies none of the actions.
 * A scripted message is not posted to Slack; the agent sees it as a new top-level message.
 * A scenario is checked against its expected result from the build plan (section 8). For all seven,
 * three rounds in a row, use npm run scenarios.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/config/config.ts";
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { runAgent } from "../src/agent/loop.ts";
import { openRouterClient } from "../src/agent/openrouter.ts";
import { evaluate } from "../src/agent/policy.ts";
import { loadSystemPrompt } from "../src/agent/prompt.ts";
import { actionIssue, actionText } from "../src/agent/proposal.ts";
import { linearReader, type Readers, slackReader, type ThreadMessage } from "../src/agent/readers.ts";
import { CHECKERS, isScenarioName } from "../src/agent/scenarios.ts";
import { startLedger, type ToolContext } from "../src/agent/tools.ts";
import { SCENARIOS } from "../src/demo/say.ts";
import { realHttp } from "../src/seed/http.ts";
import { notionPort } from "../src/seed/notion.ts";

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const ti = args.indexOf("--ts");
const existingTs = ti >= 0 ? args[ti + 1] : undefined;
const rest = args.filter((a, i) => !a.startsWith("--") && (ti < 0 || i !== ti + 1));

if (!existingTs && rest.length === 0) {
  console.log("Usage: npm run agent -- <scenario> | <persona> \"text\" | --ts <slack ts>   [--json]\nScenarios:");
  for (const [k, v] of Object.entries(SCENARIOS)) console.log(`  ${k.padEnd(17)} ${v.note}`);
  process.exit(0);
}

loadDotEnv();
const { env } = checkEnv(process.env);
const { config, findings } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
const missing = (["OPENROUTER_API_KEY", "OPENROUTER_MODEL", "SLACK_BOT_TOKEN", "LINEAR_API_KEY", "NOTION_TOKEN"] as const).filter((k) => !env[k]);
if (!config || missing.length) {
  if (!config) console.error(findings.map((f) => `${f.area} ${f.item}: ${f.message}`).join("\n"));
  if (missing.length) console.error(`Missing in .env: ${missing.join(", ")}`);
  console.error("Run npm run check-setup for details.");
  process.exit(1);
}
const engagement = config.engagements[0]!;
const channel = engagement.slack_channel_id;

const realSlack = slackReader(realHttp, env.SLACK_BOT_TOKEN!);
const readers: Readers = { slack: realSlack, linear: linearReader(realHttp, env.LINEAR_API_KEY!), notion: notionPort(realHttp, env.NOTION_TOKEN!) };

// ---- the message to handle
let message: ToolContext["message"];
let scenario: string | null = null;
if (existingTs) {
  const m = (await realSlack.thread(channel, existingTs)).find((x) => x.ts === existingTs);
  if (!m) {
    console.error(`No message ${existingTs} in the engagement's channel.`);
    process.exit(1);
  }
  message = { ts: m.ts, text: m.text, userId: m.userId };
} else {
  const [first, ...words] = rest;
  const s = SCENARIOS[first!];
  if (s) scenario = first!;
  const as = s ? s.as : first!;
  const text = s ? s.text : words.join(" ");
  const person = engagement.roster.find((p) => p.name.toLowerCase() === as.toLowerCase());
  if (!person || !text.trim()) {
    console.error(`"${first}" is neither a scenario nor a roster member followed by message text.`);
    process.exit(1);
  }
  // A new top-level message that is not in Slack: the thread tool sees it alone, history sees what came before.
  const ts = `${Math.floor(Date.now() / 1000)}.000100`;
  message = { ts, text, userId: person.slack };
  const virtual: ThreadMessage = { ts, threadTs: null, userId: person.slack, username: null, isBot: false, text, replyCount: 0 };
  readers.slack = {
    thread: (c, t) => (t === ts ? Promise.resolve([virtual]) : realSlack.thread(c, t)),
    recent: (c, before, limit) => realSlack.recent(c, before, limit),
  };
}

const ledger = startLedger(message);
const ctx: ToolContext = { engagement, readers, ledger, message };
const client = openRouterClient(realHttp, { apiKey: env.OPENROUTER_API_KEY!, model: env.OPENROUTER_MODEL!, referer: env.OPENROUTER_REFERER, title: env.OPENROUTER_TITLE });

console.log(`Client Request Assistant: prototype on synthetic data. Model ${client.model}.`);
console.log(`Message${scenario ? ` (scenario ${scenario})` : ""}: "${message.text}"\n`);

const outcome = await runAgent({
  client,
  ctx,
  systemPrompt: loadSystemPrompt({ engagement, automation: config.automation }),
  onStep: (s) => {
    if (s.kind === "model") console.log(`  model -> ${s.calls.length ? s.calls.join(", ") : "(text only)"}`);
    else console.log(`    ${s.record.ok ? "ok " : "ERR"} ${s.record.name} ${s.record.arguments.slice(0, 120)}${s.record.error ? `  ${s.record.error.split("\n")[0]}` : ""}`);
  },
});

const st = outcome.stats;
const providers = [...new Set(st.providers.map((p) => p ?? "unknown"))];
console.log(`\nProvider${providers.length > 1 ? "s" : ""}: ${providers.join(", ")}`);
console.log(`${st.modelTurns} model turns, ${st.toolCalls.length} tool calls, ${st.retries} retries, ${st.promptTokens} + ${st.completionTokens} tokens, ${(st.ms / 1000).toFixed(1)} s`);

const decision =
  outcome.status === "proposed"
    ? evaluate({ proposal: outcome.proposal, engagement, automation: config.automation, ledger, message })
    : null;

if (outcome.status === "fallback") {
  console.log(`\nFALLBACK (${outcome.reason}): ${outcome.text}`);
} else if (decision) {
  console.log(`\nClassification: ${decision.classification}. Route: ${decision.route}.`);
  console.log(`Summary: ${decision.summary}`);
  const list = (title: string, items: string[]) => items.length && console.log(`\n${title}\n${items.map((i) => `  - ${i}`).join("\n")}`);
  list("Confirmed", decision.confirmed.map((f) => `${f.fact}  [${f.sources.join(", ")}]`));
  list("Open questions", decision.openQuestions.map((q) => `${q.question}${q.who ? ` (${q.who})` : ""}`));
  list("Candidate tasks", decision.candidateTasks.map((c) => `${c.issue}: ${c.reason}`));
  const show = (a: (typeof decision.automatic)[number]) => {
    const issue = actionIssue(a);
    const text = actionText(a);
    return `${a.type}${issue ? ` ${issue}` : ""}${"person" in a ? ` -> ${a.person}` : ""}${a.type === "update_issue" ? ` ${JSON.stringify(a.changes)}` : ""}${text ? `: "${text.replace(/\n/g, " / ")}"` : ""}`;
  };
  list("Automatic", decision.automatic.map(show));
  list("Needs PM approval", decision.approval.map((i) => `${show(i.action)}${i.flags.length ? `  [${i.flags.join(", ")}]` : ""}`));
  list("Waiting for the PM to pick a task", decision.awaitingChoice.map(show));
  list("Rejected by the rules", decision.rejected.map((r) => `rule ${r.rule}: ${r.what}: ${r.reason}`));
  list("Notes", decision.notes);
  if (decision.incident) console.log(`\nIncident alert to ${decision.incident.responderSlackIds.join(", ")}: ${decision.incident.text}`);
}

if (flag("--json")) console.log(JSON.stringify({ outcome, decision }, null, 2));

// Keep a record of the run (data/ is git-ignored).
mkdirSync("data/agent-runs", { recursive: true });
const file = `data/agent-runs/${new Date().toISOString().replace(/[:.]/g, "-")}-${scenario ?? "message"}.json`;
writeFileSync(file, JSON.stringify({ model: client.model, message, outcome, decision, sources_read: ledger.all().map((s) => s.ref) }, null, 2));
console.log(`\nRun saved to ${file}`);

if (scenario && isScenarioName(scenario)) {
  const r = CHECKERS[scenario](outcome, decision, ledger, engagement);
  console.log(`
Scenario ${scenario} (build plan section 8): ${r.pass ? "PASS" : "FAIL"}`);
  for (const c of r.checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
  process.exit(r.pass ? 0 : 1);
}
process.exit(outcome.status === "proposed" ? 0 : 1);
