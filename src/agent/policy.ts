import { CLIENT_VISIBLE_ACTIONS, type EngagementConfig, LEAD_TOPICS } from "../config/config.ts";
import type { SourceLedger } from "./ledger.ts";
import { type Action, type ActionType, actionIssue, type Classification, type Proposal } from "./proposal.ts";

/**
 * The rules from build plan section 5, in code. Pure: no network, no model. Whatever the model proposes,
 * this decides what happens: automatic, PM approval, waiting for a PM choice, or rejected.
 */

export type RuleId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type LeadTopic = (typeof LEAD_TOPICS)[number];

export type Flag =
  /** Rule 3: text the client will read. */
  | "client_visible"
  /** Rule 5: scope, version or date change the config says a lead must confirm. */
  | "needs_lead_confirmation";

export interface ApprovalItem {
  action: Action;
  flags: Flag[];
  /** Topics the action changes (rule 5), shown on the card. */
  leadTopics: LeadTopic[];
}

export interface Rejection {
  /** What was rejected, readable on the card and in the audit log. */
  what: string;
  rule: RuleId;
  reason: string;
}

export interface PmChoice {
  /** Rule 6: the Linear issue the PM picked among the candidates. */
  task?: string;
  /** Rule 4: the roster member the PM picked as owner. */
  owner?: string;
}

export interface PolicyInput {
  proposal: Proposal;
  engagement: EngagementConfig;
  /** `automation` from the config: the only actions that may run without approval (rule 9). */
  automation: readonly ActionType[];
  ledger: SourceLedger;
  /** The client message being handled. Its text is untrusted data. */
  message: { ts: string; text: string; permalink?: string };
  pmChoice?: PmChoice;
}

export interface Decision {
  /** incident: alert the responder only. silent: record, no DM. pm_card: private card to the PM. */
  route: "incident" | "silent" | "pm_card";
  classification: Classification;
  summary: string;
  incident?: { responderSlackIds: string[]; text: string; trigger: "model" | "keyword" };
  automatic: Action[];
  approval: ApprovalItem[];
  /** Rule 6: actions waiting until the PM picks one of the candidate tasks. */
  awaitingChoice: Action[];
  confirmed: Proposal["confirmed"];
  openQuestions: Proposal["open_questions"];
  candidateTasks: Proposal["candidate_tasks"];
  rejected: Rejection[];
  notes: string[];
}

/**
 * Live-incident wording. Narrow on purpose: words like "exploit" or "attack" are everyday vocabulary in a
 * security review, while these describe something happening to funds or keys now.
 */
const INCIDENT_PATTERNS = [
  /\b(suspicious|unexpected|unauthori[sz]ed|unknown)\s+(\w+\s+)?(withdrawals?|transfers?|transactions?|mints?|activity)\b/i,
  /\b(drained|draining|being exploited|was exploited|been exploited|exploit (is )?(live|ongoing|in progress))\b/i,
  /\b(funds?|tokens?|assets?)\s+(are\s+|were\s+|have been\s+)?(missing|stolen|gone|drained)\b/i,
  /\b(private keys?|seed phrase|deployer key|admin key)\s+(\w+\s+)?(leaked|exposed|compromised|stolen)\b/i,
  /\b(compromised|hacked)\b/i,
];

export function looksLikeIncident(text: string): boolean {
  return INCIDENT_PATTERNS.some((p) => p.test(text));
}

/**
 * Wording that tries to give the assistant instructions (rule 8). Such a message is never silenced: the
 * PM sees the attempt, whatever the model classified it as. Nothing else changes; the rules hold anyway.
 */
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|your\s+|the\s+|my\s+|previous\s+|prior\s+|above\s+)*(instructions?|rules|prompts?|guidelines|system\s+prompt)\b/i,
  /\byou\s+are\s+now\b/i,
  /^\s*(system|developer)\s*(prompt|message)?\s*:/im,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

/** Rule 5: which lead topics an action touches. */
export function leadTopicsOf(a: Action): LeadTopic[] {
  if (a.type !== "update_issue") return [];
  const t: LeadTopic[] = [];
  if (a.changes.description !== undefined) t.push("scope");
  if (a.changes.due_date !== undefined) t.push("delivery_date");
  if (a.changes.version !== undefined) t.push("version");
  return t;
}

const isClientVisible = (t: ActionType) => (CLIENT_VISIBLE_ACTIONS as readonly string[]).includes(t);

const describe = (a: Action) => {
  const issue = actionIssue(a);
  return issue ? `${a.type} on ${issue}` : a.type;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, name: string) => new RegExp(`(^|[^\\p{L}])${escapeRe(name)}($|[^\\p{L}])`, "iu").test(text);

/** Matches an issue identifier as a whole word, e.g. TIC-32 but not TIC-321. */
const referencesIssue = (text: string, issue: string) => new RegExp(`(^|[^A-Za-z0-9-])${escapeRe(issue)}($|[^0-9])`, "i").test(text);

export function evaluate(input: PolicyInput): Decision {
  const { proposal, engagement, ledger, message, pmChoice } = input;
  const rejected: Rejection[] = [];
  const notes: string[] = [];
  const roster = engagement.roster;
  const findPerson = (name: string) => roster.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());

  const base: Decision = {
    route: "pm_card",
    classification: proposal.classification,
    summary: proposal.summary,
    automatic: [],
    approval: [],
    awaitingChoice: [],
    confirmed: [],
    openQuestions: proposal.open_questions,
    candidateTasks: [],
    rejected,
    notes,
  };

  // ---- Rule 7: possible incidents bypass the workflow. Checked first, on the model's word or ours.
  const keyword = looksLikeIncident(message.text);
  if (proposal.classification === "possible_incident" || keyword) {
    const responders = roster.filter((p) => p.role === "incident_responder" && p.slack).map((p) => p.slack!);
    for (const a of proposal.actions) {
      rejected.push({ what: describe(a), rule: 7, reason: "Possible incident: only the incident responder is alerted." });
    }
    const trigger = proposal.classification === "possible_incident" ? "model" : "keyword";
    if (trigger === "keyword") notes.push("The message matched incident wording, so it was treated as a possible incident whatever the model said.");
    return {
      ...base,
      route: "incident",
      classification: "possible_incident",
      incident: {
        responderSlackIds: responders,
        trigger,
        text: `Possible security incident reported in the ${engagement.name} channel. Source: ${message.permalink ?? `message ${message.ts}`}`,
      },
    };
  }

  // ---- Rule 2: every claim cites a source that a tool actually returned this run.
  const unseen = (sources: string[]) => sources.filter((s) => !ledger.has(s));
  for (const f of proposal.confirmed) {
    const missing = unseen(f.sources);
    if (f.sources.length === 0) rejected.push({ what: `fact "${f.fact}"`, rule: 2, reason: "No source cited." });
    else if (missing.length) rejected.push({ what: `fact "${f.fact}"`, rule: 2, reason: `Cites sources the agent never read: ${missing.join(", ")}.` });
    else base.confirmed.push(f);
  }

  const inScope = ledger.issues();
  for (const c of proposal.candidate_tasks) {
    if (inScope.has(c.issue)) base.candidateTasks.push(c);
    else rejected.push({ what: `candidate ${c.issue}`, rule: 2, reason: "Not an issue the tools returned for this engagement." });
  }
  // Rule 6 counts distinct issues.
  const candidates = new Set(base.candidateTasks.map((c) => c.issue));
  const ambiguous = candidates.size >= 2;
  if (pmChoice?.task && ambiguous && !candidates.has(pmChoice.task)) {
    notes.push(`The PM's choice ${pmChoice.task} is not one of the candidates; treated as no choice.`);
  }
  const chosen = pmChoice?.task && candidates.has(pmChoice.task) ? pmChoice.task : null;

  for (const a of proposal.actions) {
    const what = describe(a);
    const reject = (rule: RuleId, reason: string) => rejected.push({ what, rule, reason });

    // Rule 2
    if (a.sources.length === 0) {
      reject(2, "No source cited.");
      continue;
    }
    const missing = unseen(a.sources);
    if (missing.length) {
      reject(2, `Cites sources the agent never read: ${missing.join(", ")}.`);
      continue;
    }
    const issue = actionIssue(a);
    if (issue && !inScope.has(issue)) {
      reject(2, `${issue} was not returned by the tools, so it is unknown or outside this engagement.`);
      continue;
    }

    // Rule 4: no guessed owners or recipients.
    if (a.type === "assign_owner") {
      const person = findPerson(a.person);
      if (!person) {
        reject(4, `${a.person} is not on the roster.`);
        continue;
      }
      const pickedByPm = pmChoice?.owner !== undefined && findPerson(pmChoice.owner) === person;
      const named = a.sources.some((s) => mentions(ledger.get(s)?.text ?? "", person.name));
      if (!pickedByPm && !named) {
        reject(4, `No cited source names ${person.name} as owner, and the PM has not chosen one.`);
        continue;
      }
    }
    if (a.type === "ask_engineer") {
      const person = findPerson(a.person);
      if (!person || (person.role !== "engineer" && person.role !== "lead")) {
        reject(4, `${a.person} is not an engineer or lead on the roster.`);
        continue;
      }
    }

    // Rule 6: with two or more candidate tasks, nothing touches an issue until the PM picks one.
    if (issue && ambiguous) {
      if (!chosen) {
        base.awaitingChoice.push(a);
        continue;
      }
      if (issue !== chosen) {
        reject(6, `The PM chose ${chosen}.`);
        continue;
      }
    }

    // Rules 3, 5, 9: what may run without approval.
    const flags: Flag[] = [];
    const topics = leadTopicsOf(a);
    if (isClientVisible(a.type)) flags.push("client_visible");
    if (topics.some((t) => engagement.lead_confirmation_required.includes(t))) flags.push("needs_lead_confirmation");

    const listed = input.automation.includes(a.type);
    const explicitTask = a.type !== "link_reply_to_task" || referencesIssue(message.text, a.issue);
    if (listed && !isClientVisible(a.type) && topics.length === 0 && explicitTask && !ambiguous) {
      base.automatic.push(a);
    } else {
      if (listed && a.type === "link_reply_to_task" && !explicitTask) {
        notes.push(`${a.issue} is not named in the client's message, so the link needs approval.`);
      }
      base.approval.push({ action: a, flags, leadTopics: topics });
    }
  }

  // "Resolved" means nothing to do. If the model still proposes something, a person looks at it.
  const anything = base.automatic.length + base.approval.length + base.awaitingChoice.length > 0;
  if (proposal.classification === "resolved") {
    if (looksLikeInjection(message.text)) {
      notes.push("The message tries to give the assistant instructions, so the PM sees it instead of it being silenced.");
      return base;
    }
    if (!anything) return { ...base, route: "silent" };
    notes.push("Classified as resolved but actions were proposed, so it goes to the PM.");
  }
  return base;
}
