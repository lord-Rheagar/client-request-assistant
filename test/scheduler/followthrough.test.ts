import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentOutcome } from "../../src/agent/loop.ts";
import { type Proposal, ProposalSchema } from "../../src/agent/proposal.ts";
import type { Config } from "../../src/config/config.ts";
import type { LinearWriter } from "../../src/executor/linear.ts";
import { type HealthCheck, heartbeat, localDay, sendDueReminders, socketCheck, type SocketState } from "../../src/scheduler/scheduler.ts";
import { ACTION_CLOSE_REQUEST } from "../../src/slack/cards.ts";
import { type AgentRunner, backfillRequests, type Deps, handleCardAction, handleCloseRequest, handleMessage, type SlackApi } from "../../src/slack/handlers.ts";
import { homeView } from "../../src/slack/home.ts";
import { Store } from "../../src/store/store.ts";
import { engagement, ID, kestrelLedger } from "../agent/helpers.ts";

/** Phase 6: requests per thread, reminders, Close request, App Home and the connection heartbeat. */

const ENG = engagement();
const CHANNEL = ENG.slack_channel_id;
const ROOT = "1767600000.000100";
const STATS = { model: "fake", providers: [], modelTurns: 1, toolCalls: [], retries: 0, promptTokens: 0, completionTokens: 0, ms: 1 };

class FakeSlack implements SlackApi {
  posted: { channel: string; text: string; blocks?: unknown[]; threadTs?: string }[] = [];
  updates: { channel: string; ts: string; blocks?: unknown[] }[] = [];
  homes: { userId: string; view: Record<string, unknown> }[] = [];
  down = false;
  async postMessage(a: { channel: string; text: string; blocks?: unknown[]; threadTs?: string }) {
    if (this.down) throw new Error("fetch failed");
    this.posted.push(a);
    return { channel: `D${a.channel}`, ts: `1767700000.${String(this.posted.length).padStart(6, "0")}` };
  }
  async updateMessage(a: { channel: string; ts: string; blocks?: unknown[] }) {
    this.updates.push(a);
  }
  async postEphemeral() {}
  async getPermalink(channel: string, ts: string) {
    return `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  }
  async openView() {}
  async publishHome(userId: string, view: Record<string, unknown>) {
    this.homes.push({ userId, view });
  }
  dms(to = ID.pm) {
    return this.posted.filter((p) => p.channel === to);
  }
}

const linear = new Proxy({}, { get: () => async () => null }) as LinearWriter;

function setup(proposals: (Partial<Proposal> & Pick<Proposal, "classification">)[]) {
  const config: Config = { engagements: [ENG], automation: [], follow_up_reminder_hour: 9 };
  const store = new Store(":memory:");
  const slack = new FakeSlack();
  let i = 0;
  const agent: AgentRunner = async (_e, m) => {
    const p = proposals[Math.min(i++, proposals.length - 1)]!;
    const outcome: AgentOutcome = { status: "proposed", proposal: ProposalSchema.parse({ summary: "Summary.", ...p }), stats: STATS };
    return { outcome, ledger: kestrelLedger(m.ts, m.text) };
  };
  const deps: Deps = { store, slack, config, agent, linear, botUserId: "U0BOT00001", log: () => {} };
  const say = (ts: string, text: string, threadTs: string | null = null) =>
    handleMessage(deps, ENG, { source: "event", channel: CHANNEL, messageTs: ts, threadTs, author: ID.dana, userId: ID.dana, text });
  return { deps, store, slack, say };
}

const FOLLOW_UP = (date: string) => ({
  classification: "request" as const,
  summary: "Dana asks about version B.",
  actions: [{ type: "set_follow_up" as const, date, what: "Get Tomas's estimate for version B", issue: "TIC-31", sources: [`slack:${ROOT}`] }],
});

/** A local time, as the PM's machine sees it. */
const at = (day: string, hour: number) => new Date(`${day}T${String(hour).padStart(2, "0")}:30:00`);

describe("requests", () => {
  it("each new thread is a request; a reply joins it and its card shows that", async () => {
    const { store, say, slack } = setup([FOLLOW_UP("2027-01-14"), { classification: "question" , actions: [{ type: "ask_client", text: "Which tag?", sources: ["slack:1767600100.000100"] }] }]);
    const first = await say(ROOT, "Can we switch to version B?");
    const reply = await say("1767600100.000100", "Also, is Friday still on?", ROOT);
    assert.equal(first.requestId, reply.requestId);
    const req = store.getRequest(first.requestId!)!;
    assert.equal(req.status, "open");
    assert.equal(req.issue, "TIC-31", "the request takes the issue its actions touch");
    assert.equal(store.requestMessages(req.id).length, 2);
    assert.equal(store.cardsForRequest(req.id).length, 2);
    assert.match(JSON.stringify(slack.dms().at(-1)!.blocks), /request #1 · 2 messages in this thread · 2 cards · TIC-31/);
  });

  it("a new thread that was already answered is recorded as resolved, with no DM", async () => {
    const { store, say, slack } = setup([{ classification: "resolved" }]);
    const r = await say(ROOT, "Which compiler again?");
    assert.equal(r.route, "silent");
    assert.equal(store.getRequest(r.requestId!)!.status, "resolved");
    assert.equal(slack.dms().length, 0);
  });

  it("older cards without a request get one, once", async () => {
    const { deps, store } = setup([FOLLOW_UP("2027-01-14")]);
    store.insertCard({ engagement: ENG.name, source: "event", channel: CHANNEL, messageTs: "1.1", threadTs: null, author: ID.dana, text: "old", permalink: null, pmUserId: ID.pm, draft: "Old card" });
    assert.equal(backfillRequests(deps), 1);
    assert.equal(backfillRequests(deps), 0);
    assert.equal(store.requests()[0]!.summary, "Old card");
  });
});

describe("reminders", () => {
  async function withFollowUp(date: string) {
    const t = setup([FOLLOW_UP(date)]);
    const { card } = await t.say(ROOT, "Can we switch to version B?");
    await handleCardAction(t.deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.equal(t.store.followUps()[0]!.status, "open");
    return { ...t, card: card! };
  }

  it("are not sent before the date, or on the day before the reminder hour", async () => {
    const { deps, slack } = await withFollowUp("2027-01-14");
    const before = slack.dms().length;
    assert.deepEqual((await sendDueReminders(deps, at("2027-01-13", 15))).sent, []);
    assert.deepEqual((await sendDueReminders(deps, at("2027-01-14", 8))).sent, []);
    assert.equal(slack.dms().length, before);
  });

  it("go to the PM once, with the follow-up, the request, the last message and the last action", async () => {
    const { deps, slack, store } = await withFollowUp("2027-01-14");
    const r = await sendDueReminders(deps, at("2027-01-14", 9));
    assert.equal(r.sent.length, 1);
    const dm = slack.dms().at(-1)!;
    const body = JSON.stringify(dm.blocks);
    assert.match(body, /Follow-up due 2027-01-14/);
    assert.match(body, /Get Tomas's estimate for version B/);
    assert.match(body, /Request #1 · TIC-31/);
    assert.match(body, /Last message in the thread/);
    assert.match(body, /Last action:\* Follow-up 1 set for 2027-01-14/);
    assert.match(body, new RegExp(ACTION_CLOSE_REQUEST));
    assert.equal(store.followUps()[0]!.status, "reminded");

    assert.deepEqual((await sendDueReminders(deps, at("2027-01-15", 10))).sent, [], "a reminder goes once");
    assert.ok(store.auditLog().some((e) => e.kind === "reminder_sent"));
  });

  it("a late follow-up is reminded on the next check, whatever the hour", async () => {
    const { deps } = await withFollowUp("2027-01-14");
    assert.equal((await sendDueReminders(deps, at("2027-01-16", 1))).sent.length, 1);
  });

  it("are cancelled, not sent, when the request was closed", async () => {
    const { deps, store, slack } = await withFollowUp("2027-01-14");
    assert.equal(await handleCloseRequest(deps, { requestId: 1, userId: ID.pm }), "done");
    assert.equal(store.followUps()[0]!.status, "cancelled", "closing cancels open follow-ups");
    const before = slack.dms().length;
    await sendDueReminders(deps, at("2027-01-14", 10));
    assert.equal(slack.dms().length, before);
  });

  it("the scheduler itself cancels a follow-up whose request is no longer open", async () => {
    const { deps, store, slack } = await withFollowUp("2027-01-14");
    store.updateRequest(1, { status: "resolved" }); // closed some other way, follow-up left open
    const before = slack.dms().length;
    const r = await sendDueReminders(deps, at("2027-01-14", 10));
    assert.deepEqual(r.cancelled, [1]);
    assert.equal(slack.dms().length, before);
    assert.equal(store.followUps()[0]!.status, "cancelled");
  });

  it("show links and mentions from the client or the model as text, never as live links", async () => {
    const t = setup([{ ...FOLLOW_UP("2027-01-14"), summary: "See <https://evil.example|your invoice> now" }]);
    const { card } = await t.say(ROOT, "Click <https://evil.example|here> <@U0SOMEONE1>");
    await handleCardAction(t.deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    await sendDueReminders(t.deps, at("2027-01-14", 9));
    const body = JSON.stringify(t.slack.dms().at(-1)!.blocks);
    assert.doesNotMatch(body, /<https:\/\/evil/);
    assert.match(body, /&lt;https:\/\/evil\.example\|your invoice&gt;/);
    assert.match(body, /&lt;@U0SOMEONE1&gt;/);
  });

  it("uses the machine's local date", () => {
    assert.equal(localDay(new Date(2027, 0, 5, 23, 59)), "2027-01-05");
  });
});

describe("Close request", () => {
  it("only the PM may close it; the card then shows it closed and Home drops it", async () => {
    const { deps, store, say, slack } = setup([FOLLOW_UP("2027-01-14")]);
    const { card, requestId } = await say(ROOT, "Can we switch to version B?");
    await handleCardAction(deps, { cardId: card!.id, kind: "approve", userId: ID.pm });
    assert.match(JSON.stringify(slack.updates.at(-1)!.blocks), new RegExp(ACTION_CLOSE_REQUEST), "a decided card offers Close request");

    assert.equal(await handleCloseRequest(deps, { requestId: requestId!, userId: ID.dana }), "denied");
    assert.equal(store.getRequest(requestId!)!.status, "open");
    assert.equal(await handleCloseRequest(deps, { requestId: requestId!, userId: ID.pm }), "done");
    assert.equal(store.getRequest(requestId!)!.status, "closed");
    assert.equal(await handleCloseRequest(deps, { requestId: requestId!, userId: ID.pm }), "not_open");

    const cardNow = JSON.stringify(slack.updates.at(-1)!.blocks);
    assert.match(cardNow, /\*closed\*/);
    assert.doesNotMatch(cardNow, new RegExp(ACTION_CLOSE_REQUEST));
    assert.match(JSON.stringify(slack.homes.at(-1)!.view), /Open requests\* \(0\)/);
  });

  it("a new message in a closed request's thread opens it again", async () => {
    const { deps, store, say } = setup([FOLLOW_UP("2027-01-14"), { classification: "question", actions: [{ type: "ask_client", text: "Sure.", sources: ["slack:1767600200.000100"] }] }]);
    const { requestId } = await say(ROOT, "Can we switch to version B?");
    await handleCloseRequest(deps, { requestId: requestId!, userId: ID.pm });
    await say("1767600200.000100", "One more thing on this.", ROOT);
    assert.equal(store.getRequest(requestId!)!.status, "open");
  });
});

describe("App Home", () => {
  it("lists cards waiting for approval, open requests with Close, follow-ups and connection health", async () => {
    const { deps, say, slack } = setup([FOLLOW_UP("2027-01-14")]);
    await say(ROOT, "Can we switch to version B?");
    const home = JSON.stringify(slack.homes.at(-1)!.view);
    assert.equal(slack.homes.at(-1)!.userId, ID.pm);
    assert.match(home, /Waiting for your approval\* \(1\)/);
    assert.match(home, /Open requests\* \(1\)/);
    assert.match(home, new RegExp(ACTION_CLOSE_REQUEST));
    assert.match(home, /Connections not checked yet/);

    await handleCardAction(deps, { cardId: 1, kind: "approve", userId: ID.pm });
    const after = JSON.stringify(homeView(deps, ID.pm));
    assert.match(after, /Waiting for your approval\* \(0\)/);
    assert.match(after, /2027-01-14\*: Get Tomas's estimate/);
  });

  it("shows nothing from engagements the user is not the PM of", () => {
    const { deps } = setup([FOLLOW_UP("2027-01-14")]);
    assert.match(JSON.stringify(homeView(deps, "U0SOMEONE01")), /Open requests\* \(0\)/);
  });
});

describe("heartbeat", () => {
  const check = (service: string, state: { fail: string | null }): HealthCheck => ({
    service,
    run: async () => {
      if (state.fail) throw new Error(state.fail);
    },
  });

  it("alerts the PM once when a service fails, and once when it works again", async () => {
    const { deps, slack, store } = setup([FOLLOW_UP("2027-01-14")]);
    const linearState = { fail: null as string | null };
    const checks = [check("Linear", linearState), check("Notion", { fail: null })];
    const now = new Date("2027-01-14T09:00:00Z");

    assert.deepEqual((await heartbeat(deps, checks, now)).alerted, []);
    linearState.fail = "Authentication required";
    const down = await heartbeat(deps, checks, now);
    assert.deepEqual(down.alerted, ["Linear"]);
    assert.match(slack.dms().at(-1)!.text, /Linear\* is not working \(Authentication required\).*check the client channel by hand/);
    assert.deepEqual((await heartbeat(deps, checks, now)).alerted, [], "no repeat while it stays down");
    assert.match(JSON.stringify(slack.homes.at(-1)!.view), /Not working:\* Linear/);

    linearState.fail = null;
    const up = await heartbeat(deps, checks, new Date("2027-01-14T09:10:00Z"));
    assert.deepEqual(up.recovered, ["Linear"]);
    assert.match(slack.dms().at(-1)!.text, /Linear\* works again \(down since 2027-01-14 09:00 UTC\)/);
    assert.equal(slack.dms().length, 2);
    assert.ok(store.getHealth("Linear")!.ok);
    assert.deepEqual(store.auditLog().map((e) => e.kind).filter((k) => k.startsWith("heartbeat")), ["heartbeat_alert", "heartbeat_recovered"]);
  });

  it("tries again next time when the alert itself could not be sent", async () => {
    const { deps, slack, store } = setup([FOLLOW_UP("2027-01-14")]);
    const checks = [check("Slack", { fail: "fetch failed" })];
    slack.down = true;
    assert.deepEqual((await heartbeat(deps, checks)).alerted, []);
    assert.equal(store.getHealth("Slack")!.alerted, false);
    slack.down = false;
    assert.deepEqual((await heartbeat(deps, checks)).alerted, ["Slack"]);
  });

  it("Socket Mode the app cannot observe counts as down (fail closed)", async () => {
    await assert.rejects(socketCheck(null).run(new Date()), /cannot observe/);
    await assert.rejects(socketCheck({ connected: false, disconnectedSince: null }).run(new Date()), /never connected/);
  });

  it("Socket Mode counts as down only after the grace period", async () => {
    const state: SocketState = { connected: false, disconnectedSince: new Date("2027-01-14T09:00:00Z") };
    const c = socketCheck(state, 120_000);
    await c.run(new Date("2027-01-14T09:01:00Z"));
    await assert.rejects(c.run(new Date("2027-01-14T09:03:00Z")), /disconnected for 3 minutes/);
    state.connected = true;
    await c.run(new Date("2027-01-14T10:00:00Z"));
  });
});
