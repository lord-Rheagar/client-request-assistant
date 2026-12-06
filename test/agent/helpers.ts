import type { EngagementConfig } from "../../src/config/config.ts";
import { SourceLedger } from "../../src/agent/ledger.ts";
import { type Proposal, ProposalSchema } from "../../src/agent/proposal.ts";
import type { IssueDetail, LinearReader, NotionReader, Readers, SlackReader, ThreadMessage } from "../../src/agent/readers.ts";
import type { Block } from "../../src/seed/types.ts";

export const ID = { dana: "U0DANA0001", tomas: "U0TOMAS001", ruth: "U0RUTH0001", sam: "U0SAM00001", pm: "U0PM000001" };
export const ROOT_PAGE = "0123456789abcdef0123456789abcd01";
export const SCOPE_PAGE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
export const NOTES_PAGE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
export const SECRET_PAGE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb9";

export function engagement(over: Partial<EngagementConfig> = {}): EngagementConfig {
  return {
    name: "Kestrel Lend v2 review (synthetic)",
    slack_channel_id: "C0KESTREL01",
    pm_slack_user_id: ID.pm,
    linear: { team_key: "TIC", project_id: "proj-kestrel", states: { pending_verification: "Pending verification", needs_lead: "Needs lead decision" } },
    notion: { page_ids: [ROOT_PAGE] },
    roster: [
      { name: "Dana", role: "client", slack: ID.dana, linear: null },
      { name: "Tomas", role: "engineer", slack: ID.tomas, linear: "lin-tomas" },
      { name: "Ruth", role: "lead", slack: ID.ruth, linear: "lin-ruth" },
      { name: "Sam", role: "incident_responder", slack: ID.sam, linear: null },
      { name: "Pat", role: "pm", slack: ID.pm, linear: null },
    ],
    lead_confirmation_required: ["scope", "delivery_date", "version"],
    ...over,
  };
}

/** A proposal with defaults filled in, as the schema would return it. */
export const proposal = (p: Partial<Proposal> & Pick<Proposal, "classification">): Proposal =>
  ProposalSchema.parse({ summary: "A summary.", ...p });

/** A ledger holding what the tools would have returned for the Kestrel Lend fixture. */
export function kestrelLedger(messageTs = "1767600000.000100", messageText = "Client message"): SourceLedger {
  const l = new SourceLedger();
  l.add({ ref: `slack:${messageTs}`, kind: "slack", text: messageText });
  l.add({ ref: "linear:TIC-31", kind: "linear", text: "Friday review: walkthrough of first findings (version A)\nOwner: Tomas" });
  l.add({ ref: "linear:TIC-32", kind: "linear", text: "Repository access for the review team\nOwner: Tomas" });
  l.add({ ref: "linear:TIC-33", kind: "linear", text: "Oracle adapter review: price feed assumptions" });
  l.add({ ref: "linear:TIC-34", kind: "linear", text: "Oracle adapter review: staleness and heartbeat checks" });
  l.add({ ref: `notion:${SCOPE_PAGE}`, kind: "notion", text: "Scope\nVersion A: tag v2.0-rc1. First findings walkthrough: Friday 2027-01-15" });
  l.add({ ref: `notion:${NOTES_PAGE}`, kind: "notion", text: "Commitments\n- Confirm the final report format with the client's legal team.\n- Tomas will run the fuzzing campaign." });
  return l;
}

// ------------------------------------------------------------------ fake readers

export class FakeSlackReader implements SlackReader {
  msgs: ThreadMessage[] = [];
  calls: string[] = [];
  say(ts: string, userId: string | null, text: string, threadTs: string | null = null, extra: Partial<ThreadMessage> = {}) {
    this.msgs.push({ ts, threadTs, userId, username: null, isBot: false, text, replyCount: 0, ...extra });
    if (threadTs) this.msgs.find((m) => m.ts === threadTs)!.replyCount++;
  }
  async thread(channel: string, ts: string) {
    this.calls.push(`thread ${channel} ${ts}`);
    const m = this.msgs.find((x) => x.ts === ts);
    if (!m) return [];
    const root = m.threadTs ?? m.ts;
    return this.msgs.filter((x) => x.ts === root || x.threadTs === root);
  }
  async recent(channel: string, beforeTs: string, limit: number) {
    this.calls.push(`recent ${channel} ${beforeTs} ${limit}`);
    return this.msgs.filter((x) => !x.threadTs && Number(x.ts) < Number(beforeTs)).slice(-limit);
  }
}

export class FakeLinearReader implements LinearReader {
  issues: IssueDetail[] = [];
  add(i: Partial<IssueDetail> & Pick<IssueDetail, "identifier" | "title">) {
    this.issues.push({
      description: "",
      state: "Todo",
      dueDate: null,
      assignee: null,
      labels: [],
      url: `https://linear.app/x/issue/${i.identifier}`,
      teamKey: "TIC",
      projectId: "proj-kestrel",
      milestone: null,
      comments: [],
      relations: [],
      ...i,
    });
  }
  async issuesInScope(s: { teamKey: string; projectId?: string }) {
    return this.issues.filter((i) => i.teamKey === s.teamKey && (!s.projectId || i.projectId === s.projectId));
  }
  async issue(identifier: string) {
    return this.issues.find((i) => i.identifier === identifier) ?? null;
  }
}

export class FakeNotionReader implements NotionReader {
  pages = new Map<string, { title: string; blocks: Block[]; parent: string | null }>();
  reads: string[] = [];
  add(id: string, title: string, blocks: Block[], parent: string | null = null) {
    this.pages.set(id, { title, blocks, parent });
  }
  async pageTitle(id: string) {
    this.reads.push(id);
    const p = this.pages.get(id);
    if (!p) throw new Error(`no page ${id}`);
    return p.title;
  }
  async childPages(parentId: string) {
    return [...this.pages.entries()].filter(([, p]) => p.parent === parentId).map(([id, p]) => ({ id, title: p.title }));
  }
  async blocks(id: string) {
    return this.pages.get(id)?.blocks ?? [];
  }
}

/** Kestrel Lend as the tools would see it, including one issue and one page outside the engagement. */
export function kestrelReaders(): { readers: Readers; slack: FakeSlackReader; linear: FakeLinearReader; notion: FakeNotionReader } {
  const slack = new FakeSlackReader();
  slack.say("1767500000.000100", ID.dana, "Quick question: which Solidity compiler version should we use to reproduce your builds?");
  slack.say("1767500100.000100", ID.tomas, "Use 0.8.24 with the optimizer at 200 runs, same as foundry.toml in the repo.", "1767500000.000100");
  slack.say("1767500200.000100", null, "Seeded persona post", null, { username: "Dana (client, synthetic)", isBot: true });

  const linear = new FakeLinearReader();
  linear.add({ identifier: "TIC-31", title: "Friday review: walkthrough of first findings (version A)", description: "Owner: Tomas", state: "In Progress", dueDate: "2027-01-15", labels: ["review"] });
  linear.add({ identifier: "TIC-32", title: "Repository access for the review team", description: "Owner: Tomas", labels: ["client-dependency"] });
  linear.add({ identifier: "TIC-33", title: "Oracle adapter review: price feed assumptions", state: "In Progress", labels: ["review"], comments: [{ author: "Tomas", body: "Started on the Chainlink path.", createdAt: "2027-01-05T10:00:00Z" }] });
  linear.add({ identifier: "TIC-34", title: "Oracle adapter review: staleness and heartbeat checks", labels: ["review"] });
  linear.add({ identifier: "TIC-2", title: "Another client's secret issue", teamKey: "TIC", projectId: "proj-other" });
  linear.add({ identifier: "OPS-9", title: "Other team's issue", teamKey: "OPS", projectId: null });

  const notion = new FakeNotionReader();
  notion.add(ROOT_PAGE, "Kestrel Lend (synthetic)", [{ type: "p", text: "Root page." }]);
  notion.add(SCOPE_PAGE, "Scope and dates", [
    { type: "h2", text: "Version in scope" },
    { type: "p", text: "Version A: tag v2.0-rc1." },
    { type: "bullet", text: "First findings walkthrough: Friday 2027-01-15" },
  ], ROOT_PAGE);
  notion.add(NOTES_PAGE, "Meeting notes", [
    { type: "todo", text: "Repository access confirmed by the engineer", checked: false },
    { type: "bullet", text: "Confirm the final report format with the client's legal team." },
  ], ROOT_PAGE);
  notion.add(SECRET_PAGE, "Another client's page", [{ type: "p", text: "Do not leak this oracle detail." }]);

  return { readers: { slack, linear, notion }, slack, linear, notion };
}
