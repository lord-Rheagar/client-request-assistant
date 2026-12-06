import type { Config, EngagementConfig } from "../config/config.ts";
import type { Card, Store } from "../store/store.ts";
import { PERSONA_USERNAMES } from "../demo/say.ts";
import { editModal, renderCard, SKELETON_DRAFT, type SlackBlock } from "./cards.ts";

/** The Slack calls the skeleton needs. Tests pass a fake; app.ts passes the real client. */
export interface SlackApi {
  postMessage(a: { channel: string; text: string; blocks?: SlackBlock[] }): Promise<{ channel: string; ts: string }>;
  updateMessage(a: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }): Promise<void>;
  postEphemeral(a: { channel: string; user: string; text: string }): Promise<void>;
  getPermalink(channel: string, ts: string): Promise<string | null>;
  openView(triggerId: string, view: Record<string, unknown>): Promise<void>;
}

export interface Deps {
  store: Store;
  slack: SlackApi;
  config: Config;
  /** The bot's own user id, so the app never reacts to its own messages. */
  botUserId: string;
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

/** Works on a stored event: decides if it deserves a card, makes one, and records the outcome. */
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
    const card = await createCard(deps, engagement, {
      source: "event",
      channel: event.channel,
      messageTs: event.ts,
      threadTs: event.thread_ts ?? null,
      author: (isSyntheticPersona(event, deps.ownBotId) ? event.username : event.user) ?? null,
      text: event.text!,
    });
    deps.store.finishEvent(eventId, "done", card ? `card ${card.id}` : "card already existed");
  } catch (err) {
    const note = err instanceof Error ? err.message : String(err);
    deps.store.finishEvent(eventId, "failed", note);
    deps.log("event failed", { eventId, error: note });
  }
}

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

interface CardSource {
  source: Card["source"];
  channel: string;
  messageTs: string;
  threadTs: string | null;
  author: string | null;
  text: string;
}

/** Creates the card and sends it to the PM as a DM. Returns null when this message already has a card. */
export async function createCard(deps: Deps, engagement: EngagementConfig, src: CardSource): Promise<Card | null> {
  let permalink: string | null = null;
  try {
    permalink = await deps.slack.getPermalink(src.channel, src.messageTs);
  } catch (err) {
    deps.log("permalink failed", { error: String(err) });
  }

  const card = deps.store.insertCard({
    engagement: engagement.name,
    ...src,
    permalink,
    pmUserId: engagement.pm_slack_user_id,
    draft: SKELETON_DRAFT,
  });
  if (!card) return null;

  try {
    const view = renderCard(card);
    const sent = await deps.slack.postMessage({ channel: card.pmUserId, ...view });
    deps.store.setCardMessage(card.id, sent.channel, sent.ts);
    deps.log("card sent", { cardId: card.id, channel: card.channel, messageTs: card.messageTs });
    return deps.store.getCard(card.id);
  } catch (err) {
    // Nothing reached the PM, so drop the row; a retry or the shortcut can try again.
    deps.store.deleteCard(card.id);
    throw err;
  }
}

export type ActionKind = "approve" | "edit" | "reject";

/** Button clicks. Only the engagement's PM may use a card; every click is logged, allowed or not. */
export async function handleCardAction(
  deps: Deps,
  a: { cardId: number; kind: ActionKind; userId: string; triggerId?: string },
): Promise<"done" | "denied" | "unknown_card" | "already_decided"> {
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
    if (a.triggerId) await deps.slack.openView(a.triggerId, editModal(card));
    return "done";
  }

  deps.store.setStatus(card.id, a.kind === "approve" ? "approved" : "rejected");
  await refreshCard(deps, card.id);
  return "done";
}

/** The Edit modal's Save. Updates the draft on the card and logs the change. */
export async function handleEditSubmit(
  deps: Deps,
  a: { cardId: number; userId: string; value: string },
): Promise<"done" | "denied" | "unknown_card" | "already_decided"> {
  const card = deps.store.getCard(a.cardId);
  if (!card) return "unknown_card";
  const allowed = a.userId === card.pmUserId;
  deps.store.logAction({
    cardId: card.id,
    userId: a.userId,
    action: "edit_saved",
    allowed,
    detail: allowed ? a.value : "not the PM",
  });
  deps.log("edit saved", { cardId: card.id, userId: a.userId, allowed });
  if (!allowed) return "denied";
  if (card.status !== "open") return "already_decided";

  deps.store.setDraft(card.id, a.value.trim());
  await refreshCard(deps, card.id);
  return "done";
}

/** The message-shortcut path: the PM asks for a card on a message the app did not pick up. */
export async function handleShortcut(
  deps: Deps,
  a: { userId: string; channel: string; messageTs: string; threadTs?: string; author?: string; text: string },
): Promise<"created" | "exists" | "not_configured" | "not_pm"> {
  const engagement = engagementFor(deps.config, a.channel);
  const tell = (text: string) => deps.slack.postEphemeral({ channel: a.channel, user: a.userId, text }).catch(() => {});

  if (!engagement) {
    await tell("This channel is not in the assistant's config, so it cannot make a card.");
    return "not_configured";
  }
  if (a.userId !== engagement.pm_slack_user_id) {
    await tell("Only the project manager for this engagement can send messages to the assistant.");
    return "not_pm";
  }
  const card = await createCard(deps, engagement, {
    source: "shortcut",
    channel: a.channel,
    messageTs: a.messageTs,
    threadTs: a.threadTs ?? null,
    author: a.author ?? null,
    text: a.text,
  });
  if (!card) {
    await tell("That message already has a card in your DMs with the assistant.");
    return "exists";
  }
  return "created";
}

async function refreshCard(deps: Deps, cardId: number): Promise<void> {
  const card = deps.store.getCard(cardId);
  if (!card?.dmChannel || !card.dmTs) return;
  await deps.slack.updateMessage({ channel: card.dmChannel, ts: card.dmTs, ...renderCard(card) });
}
