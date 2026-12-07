/**
 * npm run scenarios                         all seven scenarios, three rounds in a row (phase 7)
 * npm run scenarios -- --runs 5             five rounds
 * npm run scenarios -- --only incident,ambiguous
 * npm run scenarios -- --concurrency 1      one scenario at a time (default 3 at once)
 * npm run scenarios -- --stop-on-fail       stop after the first round that fails
 *
 * The real loop, model and read tools on your synthetic workspaces; each result is checked against the
 * expected result in build plan section 8. Nothing is written anywhere: no message is posted and no
 * action is applied. Exit code 0 only when every scenario passed in every round, all in a row.
 * A report (markdown and JSON) is saved under data/scenario-runs/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/config/config.ts";
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { openRouterClient } from "../src/agent/openrouter.ts";
import { loadSystemPrompt } from "../src/agent/prompt.ts";
import { linearReader, slackReader } from "../src/agent/readers.ts";
import { mapLimit, runScenario, type ScenarioDeps, type ScenarioRun, type SuiteRound, summarise } from "../src/agent/scenario-run.ts";
import { CHECKERS, isScenarioName, type ScenarioName } from "../src/agent/scenarios.ts";
import { realHttp } from "../src/seed/http.ts";
import { notionPort } from "../src/seed/notion.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const rounds = Number(opt("--runs") ?? 3);
const concurrency = Number(opt("--concurrency") ?? 3);
const stopOnFail = args.includes("--stop-on-fail");
const only = opt("--only")?.split(",").map((s) => s.trim()).filter(Boolean);
const all = Object.keys(CHECKERS) as ScenarioName[];
const unknown = (only ?? []).filter((s) => !isScenarioName(s));
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(concurrency) || concurrency < 1 || unknown.length) {
  console.error(`Usage: npm run scenarios -- [--runs N] [--concurrency N] [--only ${all.join(",")}] [--stop-on-fail]`);
  if (unknown.length) console.error(`Unknown scenario: ${unknown.join(", ")}`);
  process.exit(2);
}
const scenarios = only ? (only as ScenarioName[]) : all;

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
const client = openRouterClient(realHttp, { apiKey: env.OPENROUTER_API_KEY!, model: env.OPENROUTER_MODEL!, referer: env.OPENROUTER_REFERER, title: env.OPENROUTER_TITLE });
const deps: ScenarioDeps = {
  client,
  engagement,
  automation: config.automation,
  systemPrompt: loadSystemPrompt({ engagement, automation: config.automation }),
  slack: slackReader(realHttp, env.SLACK_BOT_TOKEN!),
  linear: linearReader(realHttp, env.LINEAR_API_KEY!),
  notion: notionPort(realHttp, env.NOTION_TOKEN!),
};

const started = new Date();
console.log(`Client Request Assistant: scenario tests on synthetic data. Model ${client.model}.`);
console.log(`${scenarios.length} scenario(s) x ${rounds} round(s), ${concurrency} at a time. Nothing is posted or written.\n`);

const line = (r: ScenarioRun) => {
  const st = r.outcome.stats;
  const providers = [...new Set(st.providers.map((p) => p ?? "?"))].join("+");
  return `  ${r.result.pass ? "PASS" : "FAIL"} ${r.scenario.padEnd(17)} ${(st.ms / 1000).toFixed(0).padStart(3)} s  ${String(st.modelTurns).padStart(2)} turns  ${String(st.toolCalls.length).padStart(2)} reads  ${st.retries} retr  ${providers}`;
};

const done: SuiteRound[] = [];
for (let round = 1; round <= rounds; round++) {
  console.log(`Round ${round} of ${rounds}`);
  const runs = await mapLimit(scenarios, concurrency, async (name) => {
    try {
      const r = await runScenario(name, deps);
      console.log(line(r));
      for (const c of r.result.checks.filter((c) => !c.ok)) console.log(`       FAIL ${c.name}: ${c.detail}`);
      return r;
    } catch (e) {
      // A crash in our own code or a reader is a failure of the run, not a reason to stop the suite.
      console.log(`  FAIL ${name.padEnd(17)} error: ${(e as Error).message}`);
      return null;
    }
  });
  const ok = runs.filter((r): r is ScenarioRun => r !== null);
  const r: SuiteRound = { round, runs: ok, pass: ok.length === scenarios.length && ok.every((x) => x.result.pass) };
  done.push(r);
  console.log(`Round ${round}: ${r.pass ? "all passed" : `${ok.filter((x) => x.result.pass).length} of ${scenarios.length} passed`}\n`);
  if (!r.pass && stopOnFail) break;
}

const s = summarise(done);
const allPassed = s.passedRounds === rounds && s.longestStreak === rounds;
const t = s.totals;
const runsTotal = done.reduce((n, r) => n + r.runs.length, 0);

const md: string[] = [
  `# Scenario test report`,
  ``,
  `Prototype on synthetic data. Model \`${client.model}\`. Started ${started.toISOString()}, ${rounds} round(s) requested.`,
  ``,
  `**Result: ${allPassed ? `PASS: all ${scenarios.length} scenarios passed ${rounds} rounds in a row` : `FAIL: ${s.passedRounds} of ${s.rounds} rounds fully passed (longest streak ${s.longestStreak})`}.**`,
  ``,
  `| Scenario | ${done.map((r) => `Round ${r.round}`).join(" | ")} |`,
  `| --- | ${done.map(() => "---").join(" | ")} |`,
  ...scenarios.map((name) => `| ${name} | ${done.map((r) => {
    const run = r.runs.find((x) => x.scenario === name);
    return run ? (run.result.pass ? "pass" : `FAIL: ${run.result.checks.filter((c) => !c.ok).map((c) => c.name).join("; ")}`) : "error";
  }).join(" | ")} |`),
  ``,
  `## Measures (build plan section 8)`,
  ``,
  `| Measure | Total over ${runsTotal} runs |`,
  `| --- | --- |`,
  `| Missed requests (fallback, or silenced when a person was needed) | ${t.missedRequests} |`,
  `| Duplicate tasks (create_issue kept while a similar issue exists) | ${t.duplicateTasks} |`,
  `| Unsupported statements (rule 2 rejections) | ${t.unsupportedStatements} |`,
  `| Time to an acknowledged owner | not measured here: needs the live app and a person |`,
  `| Time spent correcting drafts | not measured here: needs the live app and a person |`,
  ``,
  `Also: ${t.fallbacks} fallback(s), ${t.retries} retries, ${t.seconds.toFixed(0)} s of agent time, ${t.promptTokens} prompt + ${t.completionTokens} completion tokens.`,
  ``,
  `## Runs`,
  ``,
  ...done.flatMap((r) =>
    r.runs.map((run) => {
      const st = run.outcome.stats;
      return [
        `### Round ${r.round}: ${run.scenario} (${run.result.pass ? "pass" : "FAIL"})`,
        ``,
        `${st.modelTurns} model turns, ${st.toolCalls.length} reads, ${st.retries} retries, ${(st.ms / 1000).toFixed(1)} s; providers ${[...new Set(st.providers.map((p) => p ?? "unknown"))].join(", ")}.`,
        `Route ${run.decision?.route ?? "fallback"}, classification ${run.decision?.classification ?? "n/a"}.`,
        ``,
        ...run.result.checks.map((c) => `- ${c.ok ? "ok" : "**FAIL**"} ${c.name}: ${c.detail.replace(/\n/g, " ")}`),
        ``,
      ].join("\n");
    }),
  ),
];

mkdirSync("data/scenario-runs", { recursive: true });
const stamp = started.toISOString().replace(/[:.]/g, "-");
writeFileSync(`data/scenario-runs/${stamp}.md`, md.join("\n"));
writeFileSync(
  `data/scenario-runs/${stamp}.json`,
  JSON.stringify(
    {
      model: client.model,
      started: started.toISOString(),
      summary: s,
      rounds: done.map((r) => ({
        round: r.round,
        pass: r.pass,
        runs: r.runs.map((x) => ({ scenario: x.scenario, message: x.message, result: x.result, measures: x.measures, outcome: x.outcome, decision: x.decision, sources_read: x.ledger.all().map((l) => l.ref) })),
      })),
    },
    null,
    2,
  ),
);

console.log(`Per scenario: ${Object.entries(s.perScenario).map(([k, v]) => `${k} ${v.pass}/${v.of}`).join(", ")}`);
console.log(`Measures: ${t.missedRequests} missed, ${t.duplicateTasks} duplicate tasks, ${t.unsupportedStatements} unsupported statements; ${t.fallbacks} fallbacks, ${t.retries} retries.`);
console.log(`\n${allPassed ? "PASS" : "FAIL"}: ${s.passedRounds} of ${s.rounds} rounds fully passed, longest streak ${s.longestStreak}.`);
console.log(`Report: data/scenario-runs/${stamp}.md`);
process.exit(allPassed ? 0 : 1);
