import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentOutcome } from "../../src/agent/loop.ts";
import { type Proposal, ProposalSchema } from "../../src/agent/proposal.ts";
import type { Config } from "../../src/config/config.ts";
import type { IssueRef, LinearWriter } from "../../src/executor/linear.ts";
import { ACTION_APPROVE, ACTION_CHOOSE_TASK, fieldBlockId, INCLUDE_BLOCK } from "../../src/slack/cards.ts";
import { type AgentRunner, type Deps, handleCardAction, handleChoice, handleEditSubmit, handleMessage, type SlackApi } from "../../src/slack/handlers.ts";
import { Store } from "../../src/store/store.ts";
import { engagement, ID, kestrelLedger, NOTES_PAGE, SCOPE_PAGE } from "../agent/helpers.ts";

/**
 * Phase 5: the card's sections, Approve / Edit / Reject, the executor and the audit log, end to end with
 * fakes for Slack, Linear and the model. The policy itself is tested in test/agent/policy.test.ts.
 */

const ENG = engagement();
const CHANNEL = ENG.slack_channel_id;
const TS = "1767600000.000100";
const STATS = { model: "fake", providers: [], modelTurns: 1, toolCalls: [], retries: 0, promptTokens: 0, completionTokens: 0, ms: 1 };

class FakeSlack implements SlackApi {
  posted: { channel: string; text: string; blocks?: unknown[]; threadTs?: string }[] = [];
  updates: { channel: string; ts: string; blocks?: unknown[] }[] = [];
  views: Record<string, unknown>[] = [];
  failTo = new Set<string>();
  async postMessage(a: { channel: string; text: string; blocks?: unknown[]; threadTs?: string }) {
    if (this.failTo.has(a.channel)) throw new Error("channel_not_found");
    this.posted.push(a);
    return { channel: a.channel.startsWith("U") ? `D${a.channel}` : a.channel, ts: `1767700000.00${String(this.posted.length).padStart(4, "0")}` };
  }
  async updateMessage(a: { channel: string; ts: string; blocks?: unknown[] }) {
    this.updates.push(a);
  }
  async postEphemeral() {}
  async getPermalink(channel: string, ts: string) {
    return `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  }
  async openView(_t: string, view: Record<string, unknown>) {
    this.views.push(view);
  }
  homes: { userId: string; view: Record<string, unknown> }[] = [];
  async publishHome(userId: string, view: Record<string, unknown>) {
    this.homes.push({ userId, view });
  }
  /** Posts outside the PM's DM: what the executor sent. */
  writes() {
    return this.posted.filter((p) => p.channel !== ID.pm);
  }
  lastCard() {
    return JSON.stringify(this.updates.at(-1)?.blocks ?? this.posted.filter((p) => p.channel === ID.pm).at(-1)?.blocks);
  }
}

class FakeLinear implements LinearWriter {
  calls: string[] = [];
  issues: Record<string, IssueRef> = Object.fromEntries(
    ["TIC-31", "TIC-32", "TIC-33", "TIC-34"].map((k) => [k, { id: `id-${k}`, identifier: k, url: `https://linear.app/x/issue/${k}`, teamId: "team-tic", teamKey: "TIC", projectId: "proj-kestrel" }]),
  );
  async issue(identifier: string) {
    return this.issues[identifier] ?? null;
  }
  async stateId(_teamId: string, name: string) {
    return ["Pending verification", "Needs lead decision", "Done"].includes(name) ? `state-${name}` : null;
  }
  async teamId(key: string) {
    return key === "TIC" ? "team-tic" : null;
  }
  async comment(issueId: string, body: string) {
    this.calls.push(`comment ${issueId}: ${body}`);
    return { id: "c1", url: null };
  }
  async update(issueId: string, input: Record<string, unknown>) {
    this.calls.push(`update ${issueId} ${JSON.stringify(input)}`);
  }
  async create(input: { title: string }) {
    this.calls.push(`create ${input.title}`);
    return { identifier: "TIC-40", url: null };
  }
}

function setup(proposal: Partial<Proposal> & Pick<Proposal, "classification">, opts: { text?: string; fallback?: boolean } = {}) {
  const config: Config = { engagements: [ENG], automation: ["link_reply_to_task"], follow_up_reminder_hour: 9 };
  const store = new Store(":memory:");
  const slack = new FakeSlack();
  const linear = new FakeLinear();
  const text = opts.text ?? "Can the Friday review also cover version B?";
  const agent: AgentRunner = async () => {
    const ledger = kestrelLedger(TS, text);
    const outcome: AgentOutcome = opts.fallback
      ? { status: "fallback", reason: "timeout", detail: "no proposal within 180 seconds", text: "The agent could not process this message (no proposal within 180 seconds).", stats: STATS }
      : { status: "proposed", proposal: ProposalSchema.parse({ summary: "Summary.", ...proposal }), stats: STATS };
    return { outcome, ledger };
  };
  const deps: Deps = { store, slack, config, agent, linear, botUserId: "U0BOT00001", slackTeamUrl: "https://example.slack.com/", log: () => {} };
  const run = () => handleMessage(deps, ENG, { source: "event", channel: CHANNEL, messageTs: TS, threadTs: null, author: ID.dana, userId: ID.dana, text });
  return { deps, store, slack, linear, run };
}

const VERSION_B: Proposal = ProposalSchema.parse({
  classification: "request",
  summary: "Dana asks to switch the review to version B and keep Friday.",
  confirmed: [{ fact: "The review covers version A (v2.0-rc1).", sources: [`notion:${SCOPE_PAGE}`] }],
  open_questions: [{ question: "How long would version B take to review?", who: "Tomas" }],
  actions: [
    { type: "ask_engineer", person: "Tomas", text: "Can you estimate version B for Friday?", sources: [`slack:${TS}`, "linear:TIC-31"] },
    { type: "escalate_to_lead", impact: "Version change and maybe the date.", decision_needed: "Approve version B?", sources: [`notion:${SCOPE_PAGE}`] },
    { type: "update_issue", issue: "TIC-31", changes: { version: "v2.0-rc2" }, sources: [`slack:${TS}`, "linear:TIC-31"] },
    { type: "reply_to_client", text: "Thanks <!channel>, we are checking with the team.", sources: [`slack:${TS}`] },
  ],
});

describe("the card", () => {
  it("shows summary, confirmed facts with sources, open questions, actions with flags, and the buttons", async () => {
    const { run, slack, store } = setup(VERSION_B);
    const r = await run();
    assert.equal(r.route, "pm_card");
    const card = JSON.stringify(slack.posted[0]!.blocks);
    for (const s of ["Summary", "Confirmed", "Open questions", "Proposed actions", "Sources read", "card_approve", "card_edit", "card_reject"]) {
      assert.ok(card.includes(s), `card shows ${s}`);
    }
    assert.match(card, /notion\.so\/a{31}1\|Notion page/, "Notion source is a link");
    assert.match(card, /The client will read this text/);
    assert.match(card, /Needs lead confirmation \(version\)/);
    assert.match(card, /Approve 4/);
    assert.equal(store.cardActions(r.card!.id).length, 4);
    assert.equal(slack.writes().length, 0, "nothing is sent before Approve");
  });

  it("the Approve button asks for confirmation and counts what the client will read", async () => {
    const { run, slack } = setup(VERSION_B);
    await run();
    const actions = (slack.posted[0]!.blocks as { type: string; elements?: { action_id: string; confirm?: { text: { text: string } } }[] }[]).find((b) => b.type === "actions")!;
    const approve = actions.elements!.find((e) => e.action_id === ACTION_APPROVE)!;
    assert.match(approve.confirm!.text.text, /4 actions will run now\. 1 of them posts text the client will read/);
  });
});

describe("Approve", () => {
  it("runs every proposed action once, records the results and logs each write", async () => {
    const { run, deps, slack, linear, store } = setup(VERSION_B);
    const { card } = await run();
    assert.equal(await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm }), "done");

    const writes = slack.writes();
    assert.deepEqual(writes.map((w) => w.channel).sort(), [CHANNEL, ID.ruth, ID.tomas].sort());
    const toClient = writes.find((w) => w.channel === CHANNEL)!;
    assert.equal(toClient.threadTs, TS);
    assert.equal(toClient.text, "Thanks @channel, we are checking with the team.", "broadcast mentions are flattened");
    assert.match(linear.calls.join("\n"), /comment id-TIC-31: Version in scope changed to v2\.0-rc2/);
    assert.ok(store.cardActions(card!.id).every((r) => r.status === "done"));
    assert.equal(store.auditLog({ cardId: card!.id }).filter((e) => e.kind === "write").length, 4);
    assert.match(slack.lastCard(), /Approved\. 4 done/);

    // A second click runs nothing again.
    assert.equal(await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm }), "already_decided");
    assert.equal(slack.writes().length, 3);
  });

  it("is refused for anyone but the PM", async () => {
    const { run, deps, slack } = setup(VERSION_B);
    const { card } = await run();
    assert.equal(await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.dana }), "denied");
    assert.equal(slack.writes().length, 0);
  });

  it("reports a failed write on the card and carries on with the rest", async () => {
    const { run, deps, slack, store } = setup(VERSION_B);
    slack.failTo.add(ID.tomas);
    const { card } = await run();
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    const rows = store.cardActions(card!.id);
    assert.equal(rows.find((r) => (r.action as { type: string }).type === "ask_engineer")!.status, "failed");
    assert.equal(rows.filter((r) => r.status === "done").length, 3);
    assert.match(slack.lastCard(), /3 done, 1 failed/);
  });

  it("does not run an action whose stored form was changed outside the editable text", async () => {
    const { run, deps, slack, store } = setup(VERSION_B);
    const { card } = await run();
    const row = store.cardActions(card!.id).find((r) => (r.action as { type: string }).type === "ask_engineer")!;
    // Someone changes the recipient in the database: the executor must refuse.
    store.editAction(row.id, { ...(row.action as object), person: "Dana" }, true);
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.equal(store.cardActions(card!.id).find((r) => r.id === row.id)!.status, "failed");
    assert.ok(!slack.writes().some((w) => w.channel === ID.dana));
    assert.ok(store.auditLog({ cardId: card!.id }).some((e) => e.kind === "write_blocked"));
  });
});

describe("policy re-check at Approve", () => {
  it("blocks an action the rules no longer allow, e.g. the engineer left the roster after the card was sent", async () => {
    const { run, deps, slack, store } = setup(VERSION_B);
    const { card } = await run();
    deps.config.engagements[0] = { ...ENG, roster: ENG.roster.map((p) => (p.name === "Tomas" ? { ...p, role: "client" as const } : p)) };
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    const row = store.cardActions(card!.id).find((r) => (r.action as { type: string }).type === "ask_engineer")!;
    assert.equal(row.status, "failed");
    assert.match(row.result!, /rules no longer allow/);
    assert.ok(!slack.writes().some((w) => w.channel === ID.tomas));
  });
});

describe("Reject", () => {
  it("runs nothing and marks every action skipped", async () => {
    const { run, deps, slack, linear, store } = setup(VERSION_B);
    const { card } = await run();
    await handleCardAction(deps, { cardId: card!.id, kind: "reject", userId: ID.pm });
    assert.equal(slack.writes().length, 0);
    assert.equal(linear.calls.length, 0);
    assert.ok(store.cardActions(card!.id).every((r) => r.status === "skipped"));
    assert.match(slack.lastCard(), /Rejected\. None of the proposed actions ran/);
  });
});

describe("Edit", () => {
  it("lets the PM change the text and leave an action out; Approve then sends the edited text only", async () => {
    const { run, deps, slack, store } = setup(VERSION_B);
    const { card } = await run();
    const rows = store.cardActions(card!.id);
    const reply = rows.find((r) => (r.action as { type: string }).type === "reply_to_client")!;
    const escalate = rows.find((r) => (r.action as { type: string }).type === "escalate_to_lead")!;

    await handleCardAction(deps, { cardId: card!.id, kind: "edit", userId: ID.pm, triggerId: "t" });
    const modal = JSON.stringify(slack.views[0]);
    assert.ok(modal.includes(fieldBlockId(reply.id, "text")) && modal.includes(INCLUDE_BLOCK));

    const keep = rows.filter((r) => r.id !== escalate.id).map((r) => String(r.id));
    const r = await handleEditSubmit(deps, { cardId: card!.id, userId: ID.pm, values: { [fieldBlockId(reply.id, "text")]: "Thanks Dana, back to you by Thursday." }, included: keep });
    assert.deepEqual(r, { status: "done" });
    assert.match(slack.lastCard(), /Edited by the PM/);
    assert.match(slack.lastCard(), /Left out: it will not run on Approve/);
    assert.match(slack.lastCard(), /Approve 3/);

    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.equal(slack.writes().find((w) => w.channel === CHANNEL)!.text, "Thanks Dana, back to you by Thursday.");
    assert.ok(!slack.writes().some((w) => w.channel === ID.ruth), "the left-out escalation did not run");
    assert.equal(store.cardActions(card!.id).find((x) => x.id === escalate.id)!.status, "skipped");
  });

  it("returns field errors for invalid input and saves nothing", async () => {
    const { run, deps, store } = setup({
      classification: "request",
      actions: [{ type: "set_follow_up", date: "2027-01-14", what: "Version B estimate from Tomas", sources: [`slack:${TS}`] }],
    });
    const { card } = await run();
    const row = store.cardActions(card!.id)[0]!;
    const r = await handleEditSubmit(deps, { cardId: card!.id, userId: ID.pm, values: { [fieldBlockId(row.id, "date")]: "next week" }, included: null });
    assert.equal(r.status, "invalid");
    assert.ok("errors" in r && r.errors[fieldBlockId(row.id, "date")]);
    assert.equal((store.cardActions(card!.id)[0]!.action as { date: string }).date, "2027-01-14");
  });
});

describe("automatic actions", () => {
  it("run when the config automates them and the message names the issue, before any click", async () => {
    const { run, linear, store, slack } = setup(
      { classification: "request", actions: [{ type: "link_reply_to_task", issue: "TIC-32", comment: "Client says access is granted.", sources: [`slack:${TS}`, "linear:TIC-32"] }] },
      { text: "Access for TIC-32 is granted." },
    );
    const { card } = await run();
    assert.match(linear.calls[0]!, /comment id-TIC-32: Client says access is granted\.\n\nClient message: https:\/\/example\.slack\.com/);
    assert.equal(store.cardActions(card!.id)[0]!.status, "done");
    assert.match(slack.lastCard(), /Done automatically/);
    assert.equal(store.auditLog({ cardId: card!.id }).find((e) => e.kind === "write")!.detail && (store.auditLog({ cardId: card!.id }).find((e) => e.kind === "write")!.detail as { by: string }).by, "automatic");
  });
});

describe("routing", () => {
  it("a possible incident alerts the responder only: no card, no other action", async () => {
    const { run, slack, linear } = setup(
      { classification: "possible_incident", actions: [{ type: "reply_to_client", text: "On it", sources: [`slack:${TS}`] }] },
      { text: "Large unexpected withdrawals are leaving our live contract right now." },
    );
    const r = await run();
    assert.equal(r.route, "incident");
    assert.deepEqual(slack.posted.map((p) => p.channel), [ID.sam]);
    assert.match(slack.posted[0]!.text, /Possible security incident/);
    assert.equal(linear.calls.length, 0);
  });

  it("tells the PM when the incident alert cannot be sent", async () => {
    const { run, slack } = setup({ classification: "possible_incident" }, { text: "Our funds were drained." });
    slack.failTo.add(ID.sam);
    const r = await run();
    assert.equal(r.route, "fallback_card");
    assert.match(slack.lastCard(), /responder alert could not be sent/);
  });

  it("a resolved message sends nothing", async () => {
    const { run, slack } = setup({ classification: "resolved" });
    assert.equal((await run()).route, "silent");
    assert.equal(slack.posted.length, 0);
  });

  it("an agent fallback becomes a card with only Dismiss", async () => {
    const { run, slack } = setup({ classification: "request" }, { fallback: true });
    assert.equal((await run()).route, "fallback_card");
    const card = slack.lastCard();
    assert.match(card, /Check this message yourself/);
    assert.match(card, /no proposal within 180 seconds/);
    assert.doesNotMatch(card, /card_approve/);
  });

  it("the same message is not handled twice", async () => {
    const { run, slack } = setup({ classification: "possible_incident" }, { text: "Our funds were drained." });
    await run();
    assert.equal((await run()).route, "exists");
    assert.equal(slack.posted.length, 1);
  });
});

describe("which task? (rule 6)", () => {
  const AMBIGUOUS = {
    classification: "request" as const,
    candidate_tasks: [
      { issue: "TIC-33", reason: "Price feed assumptions" },
      { issue: "TIC-34", reason: "Staleness checks" },
    ],
    actions: [{ type: "link_reply_to_task" as const, issue: "TIC-33", comment: "Client changed how prices are fetched.", sources: [`slack:${TS}`, "linear:TIC-33"] }],
  };

  it("waits for the PM's pick, then offers the action on the chosen task for approval", async () => {
    const { run, deps, slack, linear, store } = setup(AMBIGUOUS, { text: "Can you update the oracle task?" });
    const { card } = await run();
    assert.equal(store.cardActions(card!.id)[0]!.status, "waiting");
    assert.match(slack.lastCard(), new RegExp(ACTION_CHOOSE_TASK));
    assert.doesNotMatch(slack.lastCard(), /card_approve/, "nothing to approve before the choice");

    assert.equal(await handleChoice(deps, { cardId: card!.id, userId: ID.pm, kind: "task", value: "TIC-33" }), "done");
    const rows = store.cardActions(card!.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "proposed");
    assert.match(slack.lastCard(), /Approve 1/);

    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.match(linear.calls.join("\n"), /comment id-TIC-33/);
  });

  it("picking the other task rejects the action instead of moving it", async () => {
    const { run, deps, store, slack } = setup(AMBIGUOUS, { text: "Can you update the oracle task?" });
    const { card } = await run();
    await handleChoice(deps, { cardId: card!.id, userId: ID.pm, kind: "task", value: "TIC-34" });
    assert.equal(store.cardActions(card!.id).length, 0);
    assert.match(slack.lastCard(), /rule 6: The PM chose TIC-34/);
  });

  it("is refused for anyone but the PM", async () => {
    const { run, deps, store } = setup(AMBIGUOUS, { text: "Can you update the oracle task?" });
    const { card } = await run();
    assert.equal(await handleChoice(deps, { cardId: card!.id, userId: ID.dana, kind: "task", value: "TIC-33" }), "denied");
    assert.equal(store.cardActions(card!.id)[0]!.status, "waiting");
  });
});

describe("owner choice (rule 4)", () => {
  it("adds the assignment for approval once the PM picks a roster member", async () => {
    const { run, deps, store, linear } = setup({
      classification: "request",
      actions: [{ type: "assign_owner", issue: "TIC-32", person: "Ruth", sources: [`notion:${NOTES_PAGE}`] }],
    });
    const { card } = await run();
    assert.equal(store.cardActions(card!.id).length, 0, "no source names Ruth, so nothing is proposed");
    await handleChoice(deps, { cardId: card!.id, userId: ID.pm, kind: "owner", value: "Ruth" });
    assert.equal(store.cardActions(card!.id).length, 1);
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.match(linear.calls.join("\n"), /update id-TIC-32 \{"assigneeId":"lin-ruth"\}/);
  });
});

describe("executor scope", () => {
  it("refuses to write to an issue outside the engagement's team", async () => {
    const { run, deps, linear, store } = setup({
      classification: "request",
      actions: [{ type: "update_issue", issue: "TIC-31", changes: { state: "Done" }, sources: [`slack:${TS}`, "linear:TIC-31"] }],
    });
    linear.issues["TIC-31"] = { ...linear.issues["TIC-31"]!, teamKey: "OTH" };
    const { card } = await run();
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    const row = store.cardActions(card!.id)[0]!;
    assert.equal(row.status, "failed");
    assert.match(row.result!, /belongs to team OTH/);
    assert.equal(linear.calls.length, 0);
  });

  it("fails clearly on a state the team does not have", async () => {
    const { run, deps, store } = setup({
      classification: "request",
      actions: [{ type: "update_issue", issue: "TIC-32", changes: { state: "Shipped" }, sources: [`slack:${TS}`, "linear:TIC-32"] }],
    });
    const { card } = await run();
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.match(store.cardActions(card!.id)[0]!.result!, /no state named "Shipped"/);
  });
});
