import { SourceLedger, type SeenSource } from "../agent/ledger.ts";
import type { AgentOutcome } from "../agent/loop.ts";
import { type Decision, evaluate, type PmChoice } from "../agent/policy.ts";
import { type Action, ActionSchema, ProposalSchema } from "../agent/proposal.ts";
import type { ToolContext } from "../agent/tools.ts";
import type { Config, EngagementConfig } from "../config/config.ts";
import { PERSONA_USERNAMES } from "../demo/say.ts";
import { alertResponders, type ExecContext, execute, type SlackWriter } from "../executor/executor.ts";
import type { LinearWriter } from "../executor/linear.ts";
import type { ActionBucket, ActionStatus, Card, CardAction, RequestRecord, Store } from "../store/store.ts";
import { type CardView, EDITABLE, editModal, fieldBlockId, renderCard, type SlackBlock } from "./cards.ts";
import { publishHomes } from "./home.ts";

/** The Slack calls the handlers need. Tests pass a fake; app.ts passes the real client. */
export interface SlackApi {
  postMessage(a: { channel: string; text: string; blocks?: SlackBlock[]; threadTs?: string }): Promise<{ channel: string; ts: string }>;
  updateMessage(a: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }): Promise<void>;
  postEphemeral(a: { channel: string; user: string; text: string }): Promise<void>;
  getPermalink(channel: string, ts: string): Promise<string | null>;
  openView(triggerId: string, view: Record<string, unknown>): Promise<void>;
  /** views.publish: the App Home tab of one user. */
  publishHome(userId: string, view: Record<string, unknown>): Promise<void>;
}

/** Runs the agent loop on one message with the engagement's read tools. app.ts wires the real one. */
export type AgentRunner = (engagement: EngagementConfig, message: ToolContext["message"] & { threadTs: string | null }) => Promise<{
  outcome: AgentOutcome;
  ledger: SourceLedger;
}>;

export interface Deps {
  store: Store;
  slack: SlackApi;
  config: Config;
  /** The agent loop (phase 4). */
  agent: AgentRunner;
  /** The only Linear writes: used by the executor after the policy and, unless automatic, the PM said yes. */
  linear: LinearWriter;
  /** The bot's own user id, so the app never reacts to its own messages. */
  botUserId: string;
  /** e.g. https://example.slack.com/, to link Slack sources on the card. */
  slackTeamUrl?: string;
  /**
   * Demo mode only (DEMO_PERSONAS=1): treat posts by the synthetic personas ("Dana (client, synthetic)")
   * as people, so a scripted client message can show the assistant at work. Off by default.
   */
  acceptSyntheticPersonas?: boolean;
  /** This app's own bot_id (from auth.test). Persona posts count only when they come from it. */
  ownBotId?: string;
  /** This app's id. Posts made with the app's user tokens carry it (with a different bot_id per token). */
  ownAppId?: string;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

/** Subtypes that carry a real new message from a person. Edits, deletes, joins and bot posts are skipped. */
const ACCEPTED_SUBTYPES = new Set<string | undefined>([undefined, "thread_broadcast", "file_share"]);

export interface MessageEventPayload {
  type: "message";
  channel: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  username?: string;
  app_id?: string;
  text?: string;
}

/** A persona post is one made by this app's own bot under one of the exact fixture persona names. */
export const isSyntheticPersona = (e: MessageEventPayload, ownBotId: string | undefined): boolean =>
  Boolean(ownBotId && e.bot_id === ownBotId && e.username && PERSONA_USERNAMES.has(e.username));

export const engagementFor = (config: Config, channel: string): EngagementConfig | undefined =>
  config.engagements.find((e) => e.slack_channel_id === channel);

/**
 * Called inside Slack's acknowledgement window: store the event and say whether it is new.
 * Anything slow happens later in processEvent.
 */
export function acceptEvent(deps: Deps, eventId: string, event: MessageEventPayload): boolean {
  const isNew = deps.store.recordEvent({ eventId, kind: "message", channel: event.channel, ts: event.ts, payload: event });
  if (!isNew) deps.log("duplicate event ignored", { eventId });
  return isNew;
}

/** Works on a stored event: decides if it deserves the agent's attention, runs it, and records the outcome. */
export async function processEvent(deps: Deps, eventId: string): Promise<void> {
  const stored = deps.store.getEvent(eventId);
  if (!stored || stored.status !== "pending") return;

  try {
    const event = JSON.parse(stored.payload) as MessageEventPayload;
    const skip = skipReason(deps, event);
    if (skip) {
      deps.store.finishEvent(eventId, "ignored", skip);
      deps.log("event ignored", { eventId, reason: skip });
      return;
    }
    const engagement = engagementFor(deps.config, event.channel)!;
    const persona = isSyntheticPersona(event, deps.ownBotId) ? event.username! : null;
    const r = await handleMessage(deps, engagement, {
      source: "event",
      channel: event.channel,
      messageTs: event.ts,
      threadTs: event.thread_ts ?? null,
      author: persona ?? event.user ?? null,
      // A persona post is made by the bot; the agent should see who it stands for.
      userId: persona ? (personaSlackId(engagement, persona) ?? null) : (event.user ?? null),
      text: event.text!,
    });
    deps.store.finishEvent(eventId, "done", r.note);
  } catch (err) {
    const note = err instanceof Error ? err.message : String(err);
    deps.store.finishEvent(eventId, "failed", note);
    deps.log("event failed", { eventId, error: note });
  }
}

const personaSlackId = (e: EngagementConfig, username: string) => e.roster.find((p) => username.startsWith(`${p.name} (`))?.slack ?? undefined;

function skipReason(deps: Deps, e: MessageEventPayload): string | null {
  if (!engagementFor(deps.config, e.channel)) return "channel is not in the config";
  const persona = deps.acceptSyntheticPersonas === true && isSyntheticPersona(e, deps.ownBotId);
  const viaApp = postedViaAppForRosterMember(deps, e);
  if (!persona && !viaApp && (e.bot_id || e.user === deps.botUserId)) return "message from a bot";
  if (!persona && !ACCEPTED_SUBTYPES.has(e.subtype)) return `subtype ${e.subtype}`;
  if (persona && e.subtype && e.subtype !== "bot_message" && !ACCEPTED_SUBTYPES.has(e.subtype)) return `subtype ${e.subtype}`;
  if (!persona && !e.user) return "no author";
  if (!e.text?.trim()) return "no text";
  return null;
}

/**
 * Slack marks a post made with one of this app's user tokens (demo-say, real accounts) with the person's
 * user id and the app's own app_id. It counts as that person only when the app_id is this app's own and
 * the person is on the engagement's roster, so no other app can pass as a member.
 */
export function postedViaAppForRosterMember(deps: Deps, e: MessageEventPayload): boolean {
  if (!deps.ownAppId || e.app_id !== deps.ownAppId || !e.user || e.user === deps.botUserId) return false;
  const eng = engagementFor(deps.config, e.channel);
  return Boolean(eng?.roster.some((r) => r.slack === e.user));
}

export interface MessageSource {
  source: Card["source"];
  channel: string;
  messageTs: string;
  threadTs: string | null;
  /** Shown on the card: a Slack user id or a persona name. */
  author: string | null;
  /** The roster member's Slack id, for the agent. */
  userId: string | null;
  text: string;
}

export type Route = "pm_card" | "fallback_card" | "incident" | "silent" | "exists";

/**
 * The worker's job for one message (build plan section 2): run the agent, apply the rules, then
 * alert the responder, stay silent, or send the PM a card. Automatic actions run after the card is sent.
 */
export async function handleMessage(
  deps: Deps,
  engagement: EngagementConfig,
  src: MessageSource,
): Promise<{ route: Route; card: Card | null; note: string; requestId?: number }> {
  const at = { channel: src.channel, messageTs: src.messageTs };
  if (deps.store.cardForMessage(src.channel, src.messageTs)) return { route: "exists", card: null, note: "card already existed" };
  if (deps.store.auditLog({ messageTs: src.messageTs }).some((e) => e.kind === "routed" && e.channel === src.channel)) {
    return { route: "exists", card: null, note: "message already handled" };
  }

  let permalink: string | null = null;
  try {
    permalink = await deps.slack.getPermalink(src.channel, src.messageTs);
  } catch (err) {
    deps.log("permalink failed", { error: String(err) });
  }

  // Build plan 6: each handled message belongs to a request, one per client thread. Replies join it.
  const rootTs = src.threadTs ?? src.messageTs;
  let rootLink = rootTs === src.messageTs ? permalink : null;
  if (!rootLink) rootLink = await deps.slack.getPermalink(src.channel, rootTs).catch(() => null);
  const { request, created } = deps.store.requestForThread({ engagement: engagement.name, channel: src.channel, rootTs, permalink: rootLink });
  deps.store.addRequestMessage({ requestId: request.id, messageTs: src.messageTs, author: src.author, text: src.text });
  if (!created) deps.log("message joins request", { requestId: request.id, messageTs: src.messageTs });
  const outcomeFor = async (route: Route, card: Card | null, note: string) => {
    if (card) deps.store.linkCardToRequest(card.id, request.id);
    await publishHomes(deps);
    return { route, card, note, requestId: request.id };
  };

  const { outcome, ledger } = await deps.agent(engagement, { ts: src.messageTs, text: src.text, userId: src.userId, permalink: permalink ?? undefined, threadTs: src.threadTs });
  deps.store.audit({ ...at, kind: "agent_run", detail: { status: outcome.status, stats: outcome.stats, ...(outcome.status === "fallback" ? { reason: outcome.reason, detail: outcome.detail } : {}) } });

  if (outcome.status === "fallback") {
    deps.log("agent fallback", { messageTs: src.messageTs, reason: outcome.reason });
    const card = await sendCard(deps, engagement, src, permalink, { kind: "fallback", outcome, sources: ledger.all(), draft: outcome.text }, [], request.id);
    deps.store.audit({ ...at, cardId: card?.id, kind: "routed", detail: { route: "fallback_card" } });
    deps.store.updateRequest(request.id, { status: "open", summary: request.summary ?? "The agent could not process a message; check it yourself." });
    return outcomeFor("fallback_card", card, `fallback card ${card?.id} (${outcome.reason})`);
  }

  const decision = evaluate({
    proposal: outcome.proposal,
    engagement,
    automation: deps.config.automation,
    ledger,
    message: { ts: src.messageTs, text: src.text, permalink: permalink ?? undefined },
  });
  deps.store.audit({ ...at, kind: "proposal", detail: outcome.proposal });
  deps.store.audit({ ...at, kind: "decision", detail: decision });

  if (decision.route === "incident") {
    const writer = slackWriter(deps);
    const sent = await alertResponders(writer, decision.incident!);
    deps.store.audit({ ...at, kind: "incident_alert", detail: { ...sent, trigger: decision.incident!.trigger } });
    if (sent.sent.length === 0) {
      // Nobody was alerted: the PM must know, whatever rule 7 says about other actions.
      const text = `Possible security incident, and the responder alert could not be sent (${sent.failed.map((f) => f.error).join("; ") || "no responder on the roster"}). Alert the responder yourself.`;
      const card = await sendCard(deps, engagement, src, permalink, { kind: "fallback", outcome, sources: ledger.all(), draft: text }, [], request.id);
      deps.store.audit({ ...at, cardId: card?.id, kind: "routed", detail: { route: "fallback_card", why: "incident alert failed" } });
      deps.store.updateRequest(request.id, { status: "open", summary: "Possible incident; the responder alert failed." });
      return outcomeFor("fallback_card", card, "incident alert failed; PM told");
    }
    deps.store.audit({ ...at, kind: "routed", detail: { route: "incident" } });
    deps.log("incident alert sent", { messageTs: src.messageTs, to: sent.sent });
    deps.store.updateRequest(request.id, { status: "open", summary: "Possible incident: the responder was alerted." });
    return outcomeFor("incident", null, `incident: responder alerted (${sent.sent.join(", ")})`);
  }

  if (decision.route === "silent") {
    deps.store.audit({ ...at, kind: "routed", detail: { route: "silent" } });
    deps.log("resolved, no card", { messageTs: src.messageTs });
    // A new thread that was already answered needs nothing; a reply in an open request leaves it open.
    if (created) deps.store.updateRequest(request.id, { status: "resolved", summary: decision.summary });
    return outcomeFor("silent", null, "resolved: no DM");
  }

  deps.store.updateRequest(request.id, { status: "open", summary: decision.summary, issue: request.issue ?? issueOf(decision) });
  deps.store.audit({ ...at, kind: "request", detail: { requestId: request.id, created, reopened: !created && request.status !== "open" } });
  const card = await sendCard(deps, engagement, src, permalink, { kind: "proposal", outcome, sources: ledger.all(), decision, draft: decision.summary }, rowsFor(decision), request.id);
  if (!card) return { route: "exists", card: null, note: "card already existed" };
  deps.store.audit({ ...at, cardId: card.id, kind: "routed", detail: { route: "pm_card" } });

  // Rule 9: what the config automates runs now, without waiting for the PM; the card shows the result.
  const automatic = deps.store.cardActions(card.id).filter((r) => r.bucket === "automatic");
  if (automatic.length) {
    for (const row of automatic) await runAction(deps, card, row, "automatic");
    await refreshCard(deps, card.id);
  }
  return outcomeFor("pm_card", deps.store.getCard(card.id), `card ${card.id}`);
}

/** The Linear issue a request is about: the one its actions touch, or the only candidate. */
function issueOf(d: Decision): string | null {
  const fromActions = [...d.approval.map((i) => i.action), ...d.automatic].map((a) => ("issue" in a && typeof a.issue === "string" ? a.issue : null)).find(Boolean);
  return fromActions ?? (d.candidateTasks.length === 1 ? d.candidateTasks[0]!.issue : null);
}

function rowsFor(d: Decision): { bucket: ActionBucket; action: Action; flags: string[]; status: ActionStatus }[] {
  return [
    ...d.approval.map((i) => ({ bucket: "approval" as const, action: i.action, flags: i.flags as string[], status: "proposed" as const })),
    ...d.awaitingChoice.map((a) => ({ bucket: "awaiting" as const, action: a, flags: [], status: "waiting" as const })),
    ...d.automatic.map((a) => ({ bucket: "automatic" as const, action: a, flags: [], status: "proposed" as const })),
  ];
}

/** Stores the card with its analysis and actions, then sends it. If Slack refuses, nothing is kept, so a retry can work. */
async function sendCard(
  deps: Deps,
  engagement: EngagementConfig,
  src: MessageSource,
  permalink: string | null,
  a: { kind: "proposal" | "fallback"; outcome: AgentOutcome; sources: SeenSource[]; decision?: Decision; draft: string },
  rows: ReturnType<typeof rowsFor>,
  requestId?: number,
): Promise<Card | null> {
  const card = deps.store.insertCard({
    engagement: engagement.name,
    source: src.source,
    channel: src.channel,
    messageTs: src.messageTs,
    threadTs: src.threadTs,
    author: src.author,
    text: src.text,
    permalink,
    pmUserId: engagement.pm_slack_user_id,
    draft: a.draft,
  });
  if (!card) return null;
  deps.store.saveAnalysis({
    cardId: card.id,
    kind: a.kind,
    outcome: a.outcome,
    proposal: a.outcome.status === "proposed" ? a.outcome.proposal : null,
    sources: a.sources,
    decision: a.decision ?? null,
    pmChoice: null,
  });
  deps.store.replacePendingActions(card.id, rows);
  // Linked before the DM is sent, so the card shows its request from the start.
  if (requestId !== undefined) deps.store.linkCardToRequest(card.id, requestId);

  try {
    const sent = await deps.slack.postMessage({ channel: card.pmUserId, ...renderCard(buildView(deps, card.id)!) });
    deps.store.setCardMessage(card.id, sent.channel, sent.ts);
    deps.log("card sent", { cardId: card.id, kind: a.kind, messageTs: card.messageTs });
    return deps.store.getCard(card.id);
  } catch (err) {
    deps.store.deleteCard(card.id);
    throw err;
  }
}

/** Everything the card shows, read back from the store. */
export function buildView(deps: Deps, cardId: number): CardView | null {
  const card = deps.store.getCard(cardId);
  if (!card) return null;
  const an = deps.store.getAnalysis(cardId);
  const engagement = deps.config.engagements.find((e) => e.name === card.engagement);
  const analysis: CardView["analysis"] = !an
    ? null
    : an.kind === "fallback"
      ? { kind: "fallback", text: card.draft }
      : { kind: "proposal", decision: an.decision as Decision, sources: an.sources as SeenSource[] };
  const record = deps.store.requestForCard(cardId);
  const request = record
    ? { record, messages: deps.store.requestMessages(record.id).length, cards: deps.store.cardsForRequest(record.id).length }
    : undefined;
  return { card, analysis, actions: deps.store.cardActions(cardId), engagement, slackTeamUrl: deps.slackTeamUrl, request };
}

export async function refreshCard(deps: Deps, cardId: number): Promise<void> {
  const view = buildView(deps, cardId);
  if (!view?.card.dmChannel || !view.card.dmTs) return;
  try {
    await deps.slack.updateMessage({ channel: view.card.dmChannel, ts: view.card.dmTs, ...renderCard(view) });
  } catch (err) {
    deps.log("card update failed", { cardId, error: String(err) });
  }
}

const slackWriter = (deps: Deps): SlackWriter => ({
  post: (a) => deps.slack.postMessage({ channel: a.channel, text: a.text, threadTs: a.threadTs }),
});

/**
 * The policy, run again on the stored proposal and evidence with the PM's current choices. An action runs
 * only if the policy still puts the same action (as the model proposed it) in the bucket it is in now.
 */
function recheck(deps: Deps, card: Card, choice: PmChoice | null): Decision | null {
  const an = deps.store.getAnalysis(card.id);
  const engagement = deps.config.engagements.find((e) => e.name === card.engagement);
  if (!an || an.kind !== "proposal" || !engagement) return null;
  const ledger = new SourceLedger();
  for (const s of an.sources as SeenSource[]) ledger.add(s);
  return evaluate({
    proposal: ProposalSchema.parse(an.proposal),
    engagement,
    automation: deps.config.automation,
    ledger,
    message: { ts: card.messageTs, text: card.text, permalink: card.permalink ?? undefined },
    pmChoice: choice ?? undefined,
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only the editable text fields may differ from what the model proposed. */
function onlyTextEdited(row: CardAction): boolean {
  const a = row.action as Record<string, unknown>;
  const o = row.original as Record<string, unknown>;
  const editable = new Set((EDITABLE[(o.type as Action["type"])] ?? []).map((f) => f.key));
  const keys = new Set([...Object.keys(a), ...Object.keys(o)]);
  return [...keys].every((k) => editable.has(k) || same(a[k], o[k]));
}

async function runAction(deps: Deps, card: Card, row: CardAction, by: "automatic" | "pm"): Promise<void> {
  const engagement = deps.config.engagements.find((e) => e.name === card.engagement);
  const at = { channel: card.channel, messageTs: card.messageTs, cardId: card.id };
  const block = (why: string) => {
    deps.store.finishAction(row.id, "failed", why);
    deps.store.audit({ ...at, kind: "write_blocked", detail: { actionId: row.id, action: row.action, why } });
  };

  if (!deps.store.claimAction(row.id)) return;
  const parsed = ActionSchema.safeParse(row.action);
  if (!engagement || !parsed.success) return block("The action is not valid any more.");
  if (!onlyTextEdited(row)) return block("Only the text of an action may be edited.");

  const d = recheck(deps, card, deps.store.getAnalysis(card.id)?.pmChoice as PmChoice | null);
  const stillAllowed =
    by === "automatic"
      ? d?.automatic.some((a) => same(a, row.original))
      : d?.approval.some((i) => same(i.action, row.original));
  if (!stillAllowed) return block("The rules no longer allow this action, so it did not run.");

  const ctx: ExecContext = {
    engagement,
    message: { channel: card.channel, ts: card.messageTs, threadTs: card.threadTs, permalink: card.permalink },
    linear: deps.linear,
    slack: slackWriter(deps),
    addFollowUp: (f) => deps.store.addFollowUp({ cardId: card.id, ...f }),
  };
  const r = await execute(parsed.data, ctx);
  deps.store.finishAction(row.id, r.ok ? "done" : "failed", r.ok ? r.detail : r.error);
  const created = r.ok && parsed.data.type === "create_issue" ? /^Created ([A-Z][A-Z0-9]*-\d+)/.exec(r.detail)?.[1] : undefined;
  const req = deps.store.requestForCard(card.id);
  if (req && created && !req.issue) deps.store.updateRequest(req.id, { issue: created });
  deps.store.audit({ ...at, kind: "write", detail: { actionId: row.id, by, action: parsed.data, ok: r.ok, result: r.ok ? r.detail : r.error } });
  deps.log(r.ok ? "action done" : "action failed", { cardId: card.id, type: parsed.data.type, by, result: r.ok ? r.detail : r.error });
}

export type ActionKind = "approve" | "edit" | "reject";
export type ClickResult = "done" | "denied" | "unknown_card" | "already_decided";

/** Button clicks. Only the engagement's PM may use a card; every click is logged, allowed or not. */
export async function handleCardAction(deps: Deps, a: { cardId: number; kind: ActionKind; userId: string; triggerId?: string }): Promise<ClickResult> {
  const card = deps.store.getCard(a.cardId);
  if (!card) {
    deps.log("click on unknown card", { cardId: a.cardId, userId: a.userId });
    return "unknown_card";
  }
  const allowed = a.userId === card.pmUserId;
  deps.store.logAction({ cardId: card.id, userId: a.userId, action: a.kind, allowed, detail: allowed ? null : "not the PM" });
  deps.log("button clicked", { cardId: card.id, action: a.kind, userId: a.userId, allowed });
  if (!allowed) return "denied";
  if (card.status !== "open") return "already_decided";

  if (a.kind === "edit") {
    const view = buildView(deps, card.id);
    if (a.triggerId && view) await deps.slack.openView(a.triggerId, editModal(view));
    return "done";
  }

  if (a.kind === "reject") {
    if (!deps.store.decideCard(card.id, "rejected")) return "already_decided";
    deps.store.skipPendingActions(card.id, "Rejected by the PM.");
    deps.store.audit({ channel: card.channel, messageTs: card.messageTs, cardId: card.id, kind: "rejected", detail: { by: a.userId } });
    await refreshCard(deps, card.id);
    await publishHomes(deps);
    return "done";
  }

  // Approve: claim the card first, so a double click cannot run anything twice.
  if (!deps.store.decideCard(card.id, "approved")) return "already_decided";
  deps.store.audit({ channel: card.channel, messageTs: card.messageTs, cardId: card.id, kind: "approved", detail: { by: a.userId } });
  const rows = deps.store.cardActions(card.id).filter((r) => r.bucket !== "automatic");
  for (const r of rows.filter((r) => r.status === "proposed" && !r.included)) deps.store.finishAction(r.id, "skipped", "Left out by the PM.");
  for (const r of rows.filter((r) => r.status === "waiting")) deps.store.finishAction(r.id, "skipped", "No task was chosen.");
  await refreshCard(deps, card.id);
  for (const r of rows.filter((r) => r.status === "proposed" && r.included)) await runAction(deps, card, r, "pm");
  await refreshCard(deps, card.id);
  await publishHomes(deps);
  return "done";
}

export type EditResult = { status: ClickResult } | { status: "invalid"; errors: Record<string, string> };

/**
 * The Edit modal's Save: new text for the proposed actions, and which of them to run. Invalid input
 * returns errors for Slack to show next to the field; nothing is saved then.
 */
export async function handleEditSubmit(
  deps: Deps,
  a: { cardId: number; userId: string; values: Record<string, string>; included: string[] | null },
  opts: { refresh?: boolean } = {},
): Promise<EditResult> {
  const card = deps.store.getCard(a.cardId);
  if (!card) return { status: "unknown_card" };
  const allowed = a.userId === card.pmUserId;
  if (!allowed) {
    deps.store.logAction({ cardId: card.id, userId: a.userId, action: "edit_saved", allowed, detail: "not the PM" });
    return { status: "denied" };
  }
  if (card.status !== "open") return { status: "already_decided" };

  const rows = deps.store.cardActions(card.id).filter((r) => r.bucket === "approval" && r.status === "proposed");
  const errors: Record<string, string> = {};
  const updates: { row: CardAction; action: Action; included: boolean }[] = [];
  for (const row of rows) {
    const next: Record<string, unknown> = { ...(row.action as Record<string, unknown>) };
    for (const f of EDITABLE[(row.action as Action).type] ?? []) {
      const v = a.values[fieldBlockId(row.id, f.key)];
      if (v !== undefined) next[f.key] = v.trim();
    }
    const parsed = ActionSchema.safeParse(next);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? "");
        errors[fieldBlockId(row.id, key)] = issue.message;
      }
      continue;
    }
    updates.push({ row, action: parsed.data, included: a.included === null ? row.included : a.included.includes(String(row.id)) });
  }
  if (Object.keys(errors).length) return { status: "invalid", errors };

  const changes = updates.filter((u) => !same(u.action, u.row.action) || u.included !== u.row.included);
  for (const u of updates) deps.store.editAction(u.row.id, u.action, u.included);
  deps.store.logAction({
    cardId: card.id,
    userId: a.userId,
    action: "edit_saved",
    allowed,
    detail: JSON.stringify(changes.map((c) => ({ actionId: c.row.id, included: c.included, action: c.action }))),
  });
  deps.store.audit({ channel: card.channel, messageTs: card.messageTs, cardId: card.id, kind: "edited", detail: { by: a.userId, changes: changes.length } });
  deps.log("edit saved", { cardId: card.id, changes: changes.length });
  if (opts.refresh !== false) await refreshCard(deps, card.id);
  return { status: "done" };
}

/**
 * The PM picks the task (rule 6) or the owner (rule 4). The policy runs again with the choice and the
 * actions that have not run are rebuilt from its decision; text edits made before the choice are dropped.
 */
export async function handleChoice(deps: Deps, a: { cardId: number; userId: string; kind: "task" | "owner"; value: string }): Promise<ClickResult> {
  const card = deps.store.getCard(a.cardId);
  if (!card) return "unknown_card";
  const allowed = a.userId === card.pmUserId;
  deps.store.logAction({ cardId: card.id, userId: a.userId, action: `choose_${a.kind}`, allowed, detail: allowed ? a.value : "not the PM" });
  if (!allowed) return "denied";
  if (card.status !== "open") return "already_decided";

  const an = deps.store.getAnalysis(card.id);
  if (!an || an.kind !== "proposal") return "unknown_card";
  const choice: PmChoice = { ...((an.pmChoice as PmChoice | null) ?? {}), [a.kind]: a.value };
  const decision = recheck(deps, card, choice);
  if (!decision) return "unknown_card";
  deps.store.saveAnalysis({ ...an, decision, pmChoice: choice });
  // Automatic actions never come back from a choice: with candidates present nothing is automatic (rule 6).
  deps.store.replacePendingActions(card.id, rowsFor(decision).filter((r) => r.bucket !== "automatic"));
  deps.store.audit({ channel: card.channel, messageTs: card.messageTs, cardId: card.id, kind: "pm_choice", detail: { choice, decision } });
  const req = deps.store.requestForCard(card.id);
  if (req && a.kind === "task") deps.store.updateRequest(req.id, { issue: a.value });
  await refreshCard(deps, card.id);
  return "done";
}

/** The message-shortcut path: the PM asks the assistant to handle a message it did not pick up. */
export async function handleShortcut(
  deps: Deps,
  a: { userId: string; channel: string; messageTs: string; threadTs?: string; author?: string; text: string },
): Promise<"created" | "handled" | "exists" | "not_configured" | "not_pm"> {
  const engagement = engagementFor(deps.config, a.channel);
  const tell = (text: string) => deps.slack.postEphemeral({ channel: a.channel, user: a.userId, text }).catch(() => {});

  if (!engagement) {
    await tell("This channel is not in the assistant's config, so it cannot handle the message.");
    return "not_configured";
  }
  if (a.userId !== engagement.pm_slack_user_id) {
    await tell("Only the project manager for this engagement can send messages to the assistant.");
    return "not_pm";
  }
  if (deps.store.cardForMessage(a.channel, a.messageTs)) {
    await tell("That message already has a card in your DMs with the assistant.");
    return "exists";
  }
  await tell("Working on it. The card will arrive in your DMs with the assistant.");
  const r = await handleMessage(deps, engagement, {
    source: "shortcut",
    channel: a.channel,
    messageTs: a.messageTs,
    threadTs: a.threadTs ?? null,
    author: a.author ?? null,
    userId: a.author ?? null,
    text: a.text,
  });
  if (r.route === "exists") {
    await tell("That message was already handled.");
    return "exists";
  }
  if (r.route === "silent") await tell("The assistant found this already answered, so there is nothing to approve.");
  if (r.route === "incident") await tell("The assistant treated this as a possible incident and alerted the responder.");
  return r.card ? "created" : "handled";
}

/**
 * Close request (build plan 6): the PM closes it from a card, a reminder or App Home, after confirming the
 * action was done and the client has the outcome. Only the engagement's PM may close it.
 */
export async function handleCloseRequest(deps: Deps, a: { requestId: number; userId: string }): Promise<"done" | "denied" | "unknown_request" | "not_open"> {
  const req: RequestRecord | null = deps.store.getRequest(a.requestId);
  if (!req) return "unknown_request";
  const engagement = deps.config.engagements.find((e) => e.name === req.engagement);
  const allowed = engagement?.pm_slack_user_id === a.userId;
  deps.store.audit({ channel: req.channel, messageTs: req.rootTs, kind: "close_request", detail: { requestId: req.id, by: a.userId, allowed } });
  if (!allowed) return "denied";
  if (!deps.store.closeRequest(req.id, a.userId)) return "not_open";
  deps.log("request closed", { requestId: req.id });
  for (const c of deps.store.cardsForRequest(req.id)) await refreshCard(deps, c.id);
  await publishHomes(deps);
  return "done";
}

/** Cards made before requests existed (phase 5) get a request for their thread, so reminders and Home show them. */
export function backfillRequests(deps: Deps): number {
  let n = 0;
  for (const id of deps.store.cardIds()) {
    if (deps.store.requestForCard(id)) continue;
    const card = deps.store.getCard(id)!;
    const rootTs = card.threadTs ?? card.messageTs;
    const { request } = deps.store.requestForThread({ engagement: card.engagement, channel: card.channel, rootTs, permalink: rootTs === card.messageTs ? card.permalink : null });
    deps.store.addRequestMessage({ requestId: request.id, messageTs: card.messageTs, author: card.author, text: card.text });
    deps.store.linkCardToRequest(id, request.id);
    if (!request.summary) deps.store.updateRequest(request.id, { summary: card.draft });
    n++;
  }
  if (n) deps.log("requests backfilled for older cards", { cards: n });
  return n;
}
