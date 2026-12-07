import bolt from "@slack/bolt";
import type { Config } from "../config/config.ts";
import type { LinearWriter } from "../executor/linear.ts";
import type { Store } from "../store/store.ts";
import {
  ACTION_APPROVE,
  ACTION_CHOOSE_OWNER,
  ACTION_CHOOSE_TASK,
  ACTION_EDIT,
  ACTION_REJECT,
  FIELD_INPUT,
  INCLUDE_BLOCK,
  INCLUDE_INPUT,
  MODAL_EDIT,
  SHORTCUT_ID,
  type SlackBlock,
} from "./cards.ts";
import {
  acceptEvent,
  type ActionKind,
  type AgentRunner,
  type Deps,
  handleCardAction,
  handleChoice,
  handleEditSubmit,
  handleShortcut,
  type MessageEventPayload,
  processEvent,
  refreshCard,
  type SlackApi,
} from "./handlers.ts";
import { KeyedQueue } from "./queue.ts";

const { App, LogLevel } = bolt;

export interface RunningApp {
  stop(): Promise<void>;
}

/** Wraps Bolt's Web API client in the small interface the handlers use. */
function slackApi(client: InstanceType<typeof App>["client"]): SlackApi {
  return {
    async postMessage(a) {
      const r = await client.chat.postMessage({
        channel: a.channel,
        text: a.text,
        ...(a.blocks ? { blocks: a.blocks as never } : {}),
        ...(a.threadTs ? { thread_ts: a.threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      if (!r.channel || !r.ts) throw new Error("Slack did not return a channel and ts for the posted message");
      return { channel: r.channel, ts: r.ts };
    },
    async updateMessage(a) {
      await client.chat.update({ channel: a.channel, ts: a.ts, text: a.text, blocks: a.blocks as never });
    },
    async postEphemeral(a) {
      await client.chat.postEphemeral({ channel: a.channel, user: a.user, text: a.text });
    },
    async getPermalink(channel, ts) {
      const r = await client.chat.getPermalink({ channel, message_ts: ts });
      return r.permalink ?? null;
    },
    async openView(triggerId, view) {
      await client.views.open({ trigger_id: triggerId, view: view as never });
    },
  };
}

const actionKinds: [string, ActionKind][] = [
  [ACTION_APPROVE, "approve"],
  [ACTION_EDIT, "edit"],
  [ACTION_REJECT, "reject"],
];

export async function startSlackApp(opts: {
  botToken: string;
  appToken: string;
  config: Config;
  store: Store;
  log: Deps["log"];
  agent: AgentRunner;
  linear: LinearWriter;
  acceptSyntheticPersonas?: boolean;
}): Promise<RunningApp> {
  const app = new App({
    token: opts.botToken,
    appToken: opts.appToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
  });

  const auth = await app.client.auth.test();
  if (!auth.user_id) throw new Error("Slack auth.test did not return the bot's user id");

  const ownAppId = auth.bot_id ? (await app.client.bots.info({ bot: auth.bot_id })).bot?.app_id : undefined;

  const deps: Deps = {
    store: opts.store,
    slack: slackApi(app.client),
    config: opts.config,
    agent: opts.agent,
    linear: opts.linear,
    botUserId: auth.user_id,
    slackTeamUrl: auth.url,
    acceptSyntheticPersonas: opts.acceptSyntheticPersonas,
    ownBotId: auth.bot_id,
    ownAppId,
    log: opts.log,
  };
  const queue = new KeyedQueue((key, err) => opts.log("queue job crashed", { key, error: String(err) }));

  // Events: store first (this is the dedupe), then hand the slow part to the queue. Bolt
  // acknowledges events as soon as the listener starts, so nothing here can miss the 3-second window.
  app.event("message", async ({ event, body }) => {
    const e = event as unknown as MessageEventPayload;
    const eventId = (body as { event_id?: string }).event_id ?? `${e.channel}:${e.ts}`;
    if (!acceptEvent(deps, eventId, e)) return;
    const key = `${e.channel}:${e.thread_ts ?? e.ts}`;
    void queue.enqueue(key, () => processEvent(deps, eventId));
  });

  for (const [actionId, kind] of actionKinds) {
    app.action(actionId, async ({ ack, body, action }) => {
      await ack();
      const cardId = Number((action as { value?: string }).value);
      const triggerId = (body as { trigger_id?: string }).trigger_id;
      await handleCardAction(deps, { cardId, kind, userId: body.user.id, triggerId });
    });
  }

  for (const [actionId, kind] of [[ACTION_CHOOSE_TASK, "task"], [ACTION_CHOOSE_OWNER, "owner"]] as const) {
    app.action(actionId, async ({ ack, body, action }) => {
      await ack();
      const value = (action as { selected_option?: { value?: string } }).selected_option?.value ?? "";
      const [cardId, choice] = [Number(value.split("|")[0]), value.split("|").slice(1).join("|")];
      await handleChoice(deps, { cardId, userId: body.user.id, kind, value: choice });
    });
  }

  // The modal's answer must reach Slack within 3 seconds, so validation runs first and the card update after.
  app.view(MODAL_EDIT, async ({ ack, body, view }) => {
    const values: Record<string, string> = {};
    let included: string[] | null = null;
    for (const [blockId, inputs] of Object.entries(view.state.values)) {
      if (blockId === INCLUDE_BLOCK) {
        included = ((inputs[INCLUDE_INPUT] as { selected_options?: { value: string }[] })?.selected_options ?? []).map((o) => o.value);
      } else {
        const v = (inputs[FIELD_INPUT] as { value?: string | null })?.value;
        if (typeof v === "string") values[blockId] = v;
      }
    }
    const cardId = Number(view.private_metadata);
    const r = await handleEditSubmit(deps, { cardId, userId: body.user.id, values, included }, { refresh: false });
    if (r.status === "invalid") return void (await ack({ response_action: "errors", errors: r.errors }));
    await ack();
    if (r.status === "done") await refreshCard(deps, cardId);
  });

  app.shortcut(SHORTCUT_ID, async ({ ack, shortcut }) => {
    await ack();
    if (shortcut.type !== "message_action") return;
    const key = `${shortcut.channel.id}:${shortcut.message.thread_ts ?? shortcut.message.ts}`;
    void queue.enqueue(key, async () => {
      await handleShortcut(deps, {
        userId: shortcut.user.id,
        channel: shortcut.channel.id,
        messageTs: shortcut.message.ts,
        threadTs: shortcut.message.thread_ts,
        author: shortcut.message.user,
        text: shortcut.message.text ?? "",
      });
    });
  });

  // Anything accepted before a restart but not finished goes back on the queue.
  for (const ev of opts.store.pendingEvents()) {
    void queue.enqueue(`${ev.channel}:${ev.ts}`, () => processEvent(deps, ev.eventId));
  }

  await app.start();
  opts.log("connected to Slack", { botUserId: auth.user_id, workspace: auth.team });

  return {
    async stop() {
      await queue.idle();
      await app.stop();
    },
  };
}

export type { SlackBlock };
