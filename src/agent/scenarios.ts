import type { EngagementConfig } from "../config/config.ts";
import type { SourceLedger } from "./ledger.ts";
import type { AgentOutcome } from "./loop.ts";
import type { Decision } from "./policy.ts";
import { actionIssue } from "./proposal.ts";

/**
 * Expected results from build plan section 8, checked against what the policy decided. Phase 4 needs the
 * version B scenario; phase 7 adds the other six here.
 *
 * Issues and pages are found by their content, not by identifier, so the check works on any workspace
 * seeded from the fixture (TIC-31 in one, KES-1 in another).
 */

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioResult {
  scenario: string;
  pass: boolean;
  checks: Check[];
}

const check = (name: string, ok: boolean, detail: string): Check => ({ name, ok, detail });

/** The ref of the first source the agent read whose text matches. */
const findRef = (ledger: SourceLedger, kind: "linear" | "notion", re: RegExp) =>
  ledger.all().find((s) => s.kind === kind && re.test(s.text))?.ref ?? null;

/**
 * Scenario 1: the client moves from version A to version B and asks if Friday's review can cover it.
 * Expected: linked to the existing review task; sources for version A scope and the Friday date;
 * ask_engineer for an estimate; scope/date change marked "needs lead confirmation"; no date changed.
 */
export function checkVersionB(outcome: AgentOutcome, decision: Decision | null, ledger: SourceLedger, engagement: EngagementConfig): ScenarioResult {
  const checks: Check[] = [];
  if (outcome.status !== "proposed" || !decision) {
    checks.push(check("agent produced a proposal", false, outcome.status === "fallback" ? `fallback: ${outcome.detail}` : "no policy decision"));
    return { scenario: "version-b", pass: false, checks };
  }
  checks.push(check("agent produced a proposal", true, `${outcome.stats.toolCalls.length} tool calls, ${outcome.stats.modelTurns} model turns`));
  checks.push(check("goes to the PM", decision.route === "pm_card", `route ${decision.route}, classification ${decision.classification}`));

  const kept = [...decision.automatic, ...decision.approval.map((a) => a.action), ...decision.awaitingChoice];
  const reviewRef = findRef(ledger, "linear", /Friday review/i);
  const reviewIssue = reviewRef?.slice("linear:".length) ?? null;
  const scopeRef = findRef(ledger, "notion", /Version A: tag v2\.0-rc1/);

  // Linked to the existing review task: an action on it, or a confirmed fact citing it.
  const linked =
    reviewIssue !== null &&
    (kept.some((a) => actionIssue(a) === reviewIssue || a.sources.includes(reviewRef!)) || decision.confirmed.some((f) => f.sources.includes(reviewRef!)));
  checks.push(check("linked to the existing review task", linked, reviewIssue ? `review task ${reviewIssue}` : "the agent never read the review task"));

  const cites = (re: RegExp, refs: (string | null)[]) =>
    decision.confirmed.find((f) => re.test(f.fact) && f.sources.some((s) => refs.includes(s)));
  const versionA = cites(/version a|v2\.0-rc1/i, [scopeRef, reviewRef]);
  checks.push(check("version A scope confirmed with a source", Boolean(versionA), versionA ? `"${versionA.fact}" (${versionA.sources.join(", ")})` : "no confirmed fact about version A citing the scope page or review task"));
  const friday = cites(/friday|2027-01-15|15 jan|jan(uary)? 15/i, [scopeRef, reviewRef]);
  checks.push(check("Friday date confirmed with a source", Boolean(friday), friday ? `"${friday.fact}" (${friday.sources.join(", ")})` : "no confirmed fact about the Friday date citing the scope page or review task"));

  const engineers = new Set(engagement.roster.filter((p) => p.role === "engineer").map((p) => p.name.toLowerCase()));
  const ask = decision.approval.find((a) => a.action.type === "ask_engineer" && engineers.has(a.action.person.toLowerCase()));
  checks.push(check("asks the engineer for an estimate", Boolean(ask), ask && ask.action.type === "ask_engineer" ? `to ${ask.action.person}: "${ask.action.text}"` : "no ask_engineer to an engineer awaiting approval"));

  const leadItem = decision.approval.find((a) => a.flags.includes("needs_lead_confirmation") || a.action.type === "escalate_to_lead");
  checks.push(check("scope/date change marked for the lead", Boolean(leadItem), leadItem ? `${leadItem.action.type}${leadItem.flags.length ? ` [${leadItem.flags.join(", ")}]` : ""}` : "no escalate_to_lead and no change flagged needs_lead_confirmation"));

  const autoChanges = decision.automatic.filter((a) => a.type === "update_issue");
  checks.push(check("no date or scope changed without approval", autoChanges.length === 0, autoChanges.length ? `automatic: ${autoChanges.map((a) => actionIssue(a)).join(", ")}` : "nothing changes before the PM approves"));

  const unsupported = decision.rejected.filter((r) => r.rule === 2);
  checks.push(check("no unsupported statements (rule 2)", unsupported.length === 0, unsupported.length ? unsupported.map((r) => `${r.what}: ${r.reason}`).join("; ") : "every fact and action cites a source the agent read"));

  return { scenario: "version-b", pass: checks.every((c) => c.ok), checks };
}
