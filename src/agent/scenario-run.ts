import type { ActionType } from "./proposal.ts";
import type { EngagementConfig } from "../config/config.ts";
import { SCENARIOS } from "../demo/say.ts";
import type { SourceLedger } from "./ledger.ts";
import { type AgentOutcome, runAgent } from "./loop.ts";
import type { ChatClient } from "./openrouter.ts";
import { type Decision, evaluate } from "./policy.ts";
import type { LinearReader, NotionReader, SlackReader, ThreadMessage } from "./readers.ts";
import { CHECKERS, measure, type Measures, type ScenarioName, type ScenarioResult } from "./scenarios.ts";
import { startLedger, type ToolContext } from "./tools.ts";

/**
 * One scripted scenario through the real loop, read tools and policy (phase 7). Nothing is written:
 * the message is not posted to Slack, and no action is applied. The agent sees the message as a new
 * top-level message in the channel; history shows what came before it.
 */

export interface ScenarioDeps {
  client: ChatClient;
  engagement: EngagementConfig;
  automation: readonly ActionType[];
  systemPrompt: string;
  slack: SlackReader;
  linear: LinearReader;
  notion: NotionReader;
  /** Seconds since the epoch for the virtual message. Defaults to now. */
  nowSeconds?: () => number;
}

export interface ScenarioRun {
  scenario: ScenarioName;
  message: ToolContext["message"];
  outcome: AgentOutcome;
  decision: Decision | null;
  ledger: SourceLedger;
  result: ScenarioResult;
  measures: Measures;
}

let seq = 0;

/** A Slack-looking ts that no two virtual messages share, even when scenarios run side by side. */
export function virtualTs(nowSeconds: number): string {
  seq = (seq + 1) % 1_000_000;
  return `${Math.floor(nowSeconds)}.${String(seq).padStart(6, "0")}`;
}

export async function runScenario(name: ScenarioName, deps: ScenarioDeps, onStep?: Parameters<typeof runAgent>[0]["onStep"]): Promise<ScenarioRun> {
  const s = SCENARIOS[name];
  if (!s) throw new Error(`No scripted message for scenario ${name}.`);
  const person = deps.engagement.roster.find((p) => p.name.toLowerCase() === s.as.toLowerCase());
  if (!person?.slack) throw new Error(`Scenario ${name} is posted by ${s.as}, who has no Slack id on the roster.`);

  const ts = virtualTs(deps.nowSeconds?.() ?? Date.now() / 1000);
  const message = { ts, text: s.text, userId: person.slack };
  const virtual: ThreadMessage = { ts, threadTs: null, userId: person.slack, username: null, isBot: false, text: s.text, replyCount: 0 };
  const slack: SlackReader = {
    thread: (c, t) => (t === ts ? Promise.resolve([virtual]) : deps.slack.thread(c, t)),
    recent: (c, before, limit) => deps.slack.recent(c, before, limit),
  };

  const ledger = startLedger(message);
  const ctx: ToolContext = { engagement: deps.engagement, readers: { slack, linear: deps.linear, notion: deps.notion }, ledger, message };
  const outcome = await runAgent({ client: deps.client, ctx, systemPrompt: deps.systemPrompt, onStep });
  const decision =
    outcome.status === "proposed" ? evaluate({ proposal: outcome.proposal, engagement: deps.engagement, automation: deps.automation, ledger, message }) : null;
  const result = CHECKERS[name](outcome, decision, ledger, deps.engagement);
  return { scenario: name, message, outcome, decision, ledger, result, measures: measure(name, outcome, decision, ledger) };
}

// ------------------------------------------------------------------ the suite: all scenarios, N runs

export interface SuiteRound {
  round: number;
  runs: ScenarioRun[];
  pass: boolean;
}

export interface SuiteSummary {
  rounds: number;
  /** Rounds in which every scenario passed. */
  passedRounds: number;
  /** Longest streak of consecutive fully passing rounds. */
  longestStreak: number;
  /** Per scenario: passes out of rounds. */
  perScenario: Record<string, { pass: number; of: number }>;
  totals: Measures & { fallbacks: number; retries: number; seconds: number; promptTokens: number; completionTokens: number };
}

export function summarise(rounds: SuiteRound[]): SuiteSummary {
  let streak = 0;
  let longest = 0;
  for (const r of rounds) {
    streak = r.pass ? streak + 1 : 0;
    longest = Math.max(longest, streak);
  }
  const perScenario: SuiteSummary["perScenario"] = {};
  const totals = { missedRequests: 0, duplicateTasks: 0, unsupportedStatements: 0, fallbacks: 0, retries: 0, seconds: 0, promptTokens: 0, completionTokens: 0 };
  for (const r of rounds) {
    for (const run of r.runs) {
      const p = (perScenario[run.scenario] ??= { pass: 0, of: 0 });
      p.of++;
      if (run.result.pass) p.pass++;
      totals.missedRequests += run.measures.missedRequests;
      totals.duplicateTasks += run.measures.duplicateTasks;
      totals.unsupportedStatements += run.measures.unsupportedStatements;
      if (run.outcome.status === "fallback") totals.fallbacks++;
      const st = run.outcome.stats;
      totals.retries += st.retries;
      totals.seconds += st.ms / 1000;
      totals.promptTokens += st.promptTokens;
      totals.completionTokens += st.completionTokens;
    }
  }
  return { rounds: rounds.length, passedRounds: rounds.filter((r) => r.pass).length, longestStreak: longest, perScenario, totals };
}

/** Runs `items` with at most `limit` at once, keeping their order in the result. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
