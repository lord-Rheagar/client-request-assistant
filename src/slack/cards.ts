import type { SeenSource } from "../agent/ledger.ts";
import type { Decision } from "../agent/policy.ts";
import { leadTopicsOf } from "../agent/policy.ts";
import type { Action } from "../agent/proposal.ts";
import type { EngagementConfig } from "../config/config.ts";
import type { Card, CardAction, RequestRecord } from "../store/store.ts";

export const ACTION_APPROVE = "card_approve";
export const ACTION_EDIT = "card_edit";
export const ACTION_REJECT = "card_reject";
export const ACTION_CHOOSE_TASK = "card_choose_task";
export const ACTION_CHOOSE_OWNER = "card_choose_owner";
export const ACTION_CLOSE_REQUEST = "request_close";
export const MODAL_EDIT = "card_edit_submit";
export const SHORTCUT_ID = "send_to_assistant";
export const INCLUDE_BLOCK = "include_block";
export const INCLUDE_INPUT = "include_input";
export const FIELD_INPUT = "v";

const MAX_QUOTE = 2000;
/** Slack's limit on a section's text is 3000 characters. */
const MAX_SECTION = 2900;

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

/** What the card shows besides the card row: the agent's analysis and the actions with their state. */
export interface CardView {
  card: Card;
  analysis:
    | { kind: "proposal"; decision: Decision; sources: SeenSource[] }
    | { kind: "fallback"; text: string }
    | null;
  actions: CardAction[];
  engagement?: EngagementConfig;
  /** e.g. https://example.slack.com/ from auth.test, to link Slack sources. */
  slackTeamUrl?: string;
  /** The request (thread) this card belongs to, with how many messages and cards it has. */
  request?: { record: RequestRecord; messages: number; cards: number };
}

/**
 * Message text is untrusted. It is shown quoted, with broadcast mentions flattened to plain text
 * so a client's message cannot make the card ping anyone, and cut to a safe length.
 */
export function quoteMessage(text: string, max = MAX_QUOTE): string {
  // Broadcasts become plain words; any other <...> (links, mentions) is shown as text, not rendered.
  const flat = text.replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, "@$1").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const cut = flat.length > max ? `${flat.slice(0, max)}… (cut)` : flat;
  return cut
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

const clip = (s: string) => (s.length > MAX_SECTION ? `${s.slice(0, MAX_SECTION)}… (cut)` : s);
/** Model text shown on the card: no broadcast pings, no mrkdwn links or mentions it could inject. */
export const safe = (s: string) => s.replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, "@$1").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const section = (text: string): SlackBlock => ({ type: "section", text: { type: "mrkdwn", text: clip(text) } });
const context = (text: string): SlackBlock => ({ type: "context", elements: [{ type: "mrkdwn", text: clip(text) }] });

const CLASS_LABEL: Record<string, string> = {
  request: "Request",
  question: "Question",
  blocker: "Blocker",
  priority_change: "Priority change",
  resolved: "Already resolved",
  possible_incident: "Possible incident",
};

/** A link for a source ref, or the ref itself when no link is known. */
export function sourceLink(ref: string, view: Pick<CardView, "card" | "slackTeamUrl">, sources: SeenSource[] = []): string {
  const seen = sources.find((s) => s.ref === ref);
  const i = ref.indexOf(":");
  const kind = ref.slice(0, i);
  const id = ref.slice(i + 1);
  let url = seen?.url;
  if (!url && kind === "slack" && view.slackTeamUrl) url = `${view.slackTeamUrl.replace(/\/?$/, "/")}archives/${view.card.channel}/p${id.replace(".", "")}`;
  if (!url && kind === "notion") url = `https://www.notion.so/${id}`;
  const label = kind === "slack" ? (id === view.card.messageTs ? "this message" : `Slack ${id}`) : kind === "linear" ? id : "Notion page";
  return url ? `<${url}|${label}>` : label;
}

const cite = (refs: string[], view: CardView, sources: SeenSource[]) =>
  refs.length ? ` _(${refs.map((r) => sourceLink(r, view, sources)).join(", ")})_` : "";

/** One line saying what an action will do, and the full text people will read. */
export function describeAction(a: Action): { title: string; body: string | null } {
  switch (a.type) {
    case "link_reply_to_task":
      return { title: `Comment on *${a.issue}* with a link to the message`, body: a.comment };
    case "update_issue": {
      const c = a.changes;
      const parts = [
        c.state && `state → ${safe(c.state)}`,
        c.due_date && `due date → ${c.due_date}`,
        c.version && `version → ${safe(c.version)}`,
        c.description && "new description (below)",
      ].filter(Boolean);
      return { title: `Update *${a.issue}*: ${parts.join("; ")}`, body: c.description ?? null };
    }
    case "create_issue":
      return { title: `Create a Linear issue: *${safe(a.title)}*`, body: a.description };
    case "assign_owner":
      return { title: `Assign *${a.issue}* to *${safe(a.person)}*`, body: null };
    case "ask_client":
      return { title: "Ask the client (posted in the client thread)", body: a.text };
    case "reply_to_client":
      return { title: "Reply to the client (posted in the client thread)", body: a.text };
    case "ask_engineer":
      return { title: `Ask *${safe(a.person)}* (DM)`, body: a.text };
    case "set_follow_up":
      return { title: `Follow up on *${a.date}*${a.issue ? ` (${a.issue})` : ""}`, body: a.what };
    case "escalate_to_lead":
      return { title: "Escalate to the lead (DM)", body: `Impact: ${a.impact}\nDecision needed: ${a.decision_needed}` };
  }
}

const STATUS: Record<CardAction["status"], string> = {
  proposed: ":white_square:",
  waiting: ":hourglass_flowing_sand:",
  running: ":arrows_counterclockwise:",
  done: ":white_check_mark:",
  failed: ":x:",
  skipped: ":no_entry_sign:",
};

function actionBlock(row: CardAction, n: number, view: CardView, sources: SeenSource[]): SlackBlock {
  const a = row.action as Action;
  const d = describeAction(a);
  const mark = !row.included && row.status === "proposed" ? ":heavy_minus_sign:" : STATUS[row.status];
  const lines = [`${mark} *${n}.* ${d.title}${cite(a.sources, view, sources)}`];
  if (d.body) lines.push(quoteMessage(d.body, 1200));
  const notes: string[] = [];
  if (row.flags.includes("client_visible")) notes.push(":eyes: The client will read this text.");
  if (row.flags.includes("needs_lead_confirmation")) notes.push(`:warning: Needs lead confirmation (${leadTopicsOf(a).join(", ").replace(/_/g, " ")}).`);
  if (JSON.stringify(row.action) !== JSON.stringify(row.original)) notes.push(":pencil2: Edited by the PM.");
  if (!row.included && row.status === "proposed") notes.push("Left out: it will not run on Approve.");
  if (row.status === "waiting") notes.push("Waits until you pick the task above.");
  if (row.result) notes.push(row.status === "failed" ? `Failed: ${safe(row.result)}` : safe(row.result));
  if (notes.length) lines.push(`_${notes.join("  ")}_`);
  return section(lines.join("\n"));
}

/** The DM the PM sees. While the card is open it has buttons; afterwards it shows what happened. */
export function renderCard(view: CardView): { text: string; blocks: SlackBlock[] } {
  const { card, analysis } = view;
  const who = !card.author
    ? "someone"
    : /^[UW][A-Z0-9]{6,}$/.test(card.author)
      ? `<@${card.author}>`
      : `*${card.author.replace(/[*_~`<>&]/g, "")}*`;
  const link = card.permalink ? ` · <${card.permalink}|open in Slack>` : "";
  const open = card.status === "open";
  const blocks: SlackBlock[] = [];

  if (analysis?.kind === "fallback") {
    blocks.push({ type: "header", text: { type: "plain_text", text: "Check this message yourself" } });
    blocks.push(context(`From ${who} in <#${card.channel}>${link}${requestLine(view)}`));
    blocks.push(section(quoteMessage(card.text)));
    blocks.push(section(`:warning: ${safe(analysis.text)}`));
    blocks.push(open ? actionsBlock(card.id, [button(ACTION_REJECT, "Dismiss", card.id)]) : context("Dismissed."));
    blocks.push(footer());
    return { text: `The assistant could not process a message in <#${card.channel}>`, blocks };
  }

  const decision = analysis?.kind === "proposal" ? analysis.decision : null;
  const sources = analysis?.kind === "proposal" ? analysis.sources : [];
  blocks.push({
    type: "header",
    text: { type: "plain_text", text: decision ? `${CLASS_LABEL[decision.classification] ?? "Client message"} from the client channel` : "New client message" },
  });
  blocks.push(context(`From ${who} in <#${card.channel}>${link}${requestLine(view)}`));
  blocks.push(section(quoteMessage(card.text)));
  if (decision) blocks.push(section(`*Summary*\n${safe(decision.summary)}`));

  if (decision?.confirmed.length) {
    blocks.push(section(`*Confirmed*\n${decision.confirmed.map((f) => `• ${safe(f.fact)}${cite(f.sources, view, sources)}`).join("\n")}`));
  }
  if (decision?.openQuestions.length) {
    blocks.push(section(`*Open questions*\n${decision.openQuestions.map((q) => `• ${safe(q.question)}${q.who ? ` _(${safe(q.who)})_` : ""}`).join("\n")}`));
  }
  if (decision?.candidateTasks.length) {
    const s = section(`*Which task is it?*\n${decision.candidateTasks.map((c) => `• ${sourceLink(`linear:${c.issue}`, view, sources)}: ${safe(c.reason)}`).join("\n")}`);
    const waiting = view.actions.some((r) => r.status === "waiting");
    if (open && waiting && decision.candidateTasks.length >= 2) {
      s.accessory = {
        type: "static_select",
        action_id: ACTION_CHOOSE_TASK,
        placeholder: { type: "plain_text", text: "Pick the task" },
        options: decision.candidateTasks.map((c) => ({ text: { type: "plain_text", text: c.issue }, value: `${card.id}|${c.issue}` })),
      };
    }
    blocks.push(s);
  }

  const auto = view.actions.filter((r) => r.bucket === "automatic");
  const proposed = view.actions.filter((r) => r.bucket !== "automatic");
  if (proposed.length) {
    blocks.push({ type: "divider" });
    blocks.push(section(open ? "*Proposed actions* (they run only when you click Approve)" : "*Actions*"));
    proposed.forEach((r, i) => blocks.push(actionBlock(r, i + 1, view, sources)));
  }
  if (auto.length) {
    blocks.push(section("*Done automatically* (listed under `automation` in the config)"));
    auto.forEach((r, i) => blocks.push(actionBlock(r, i + 1, view, sources)));
  }

  const ownerRejected = decision?.rejected.some((r) => r.rule === 4 && r.what.startsWith("assign_owner"));
  if (open && ownerRejected && view.engagement) {
    const people = view.engagement.roster.filter((p) => (p.role === "engineer" || p.role === "lead") && p.linear);
    if (people.length) {
      blocks.push({
        ...section("*Owner*\nNo source names an owner, so no assignment was proposed. Pick one to add it for your approval."),
        accessory: {
          type: "static_select",
          action_id: ACTION_CHOOSE_OWNER,
          placeholder: { type: "plain_text", text: "Pick an owner" },
          options: people.map((p) => ({ text: { type: "plain_text", text: p.name }, value: `${card.id}|${p.name}` })),
        },
      });
    }
  }

  if (decision?.rejected.length) {
    blocks.push(context(`Held back by the rules: ${decision.rejected.map((r) => `${safe(r.what)} (rule ${r.rule}: ${safe(r.reason)})`).join("; ")}`));
  }
  if (decision?.notes.length) blocks.push(context(decision.notes.map(safe).join(" ")));
  if (sources.length) blocks.push(context(`Sources read: ${sources.map((s) => sourceLink(s.ref, view, sources)).join(" · ")}`));

  if (open) {
    const runnable = proposed.filter((r) => r.status === "proposed" && r.included);
    const editable = proposed.some((r) => r.status === "proposed");
    const buttons: SlackBlock[] = [];
    if (runnable.length) buttons.push(approveButton(card.id, runnable));
    if (editable) buttons.push(button(ACTION_EDIT, "Edit", card.id));
    buttons.push(button(ACTION_REJECT, runnable.length ? "Reject" : "Dismiss", card.id, runnable.length ? "danger" : undefined));
    blocks.push(actionsBlock(card.id, buttons));
  } else {
    blocks.push(context(statusLine(card, view.actions)));
    if (view.request?.record.status === "open") blocks.push(actionsBlock(card.id, [closeRequestButton(view.request.record.id)]));
  }
  blocks.push(footer());

  // Slack allows 50 blocks; keep the buttons and footer if anything has to go.
  const out = blocks.length > 50 ? [...blocks.slice(0, 47), context("(Card shortened.)"), ...blocks.slice(-2)] : blocks;
  return { text: `${decision ? CLASS_LABEL[decision.classification] : "New message"} in <#${card.channel}>`, blocks: out };
}

function requestLine(view: CardView): string {
  const r = view.request;
  if (!r) return "";
  const parts = [`request #${r.record.id}`];
  if (r.messages > 1) parts.push(`${r.messages} messages in this thread`);
  if (r.cards > 1) parts.push(`${r.cards} cards`);
  if (r.record.issue) parts.push(r.record.issue);
  if (r.record.status === "closed") parts.push("*closed*");
  return ` · ${parts.join(" · ")}`;
}

function statusLine(card: Card, rows: CardAction[]): string {
  const mine = rows.filter((r) => r.bucket !== "automatic");
  if (card.status === "rejected") {
    return mine.length ? ":no_entry_sign: Rejected. None of the proposed actions ran." : ":no_entry_sign: Dismissed.";
  }
  if (mine.some((r) => r.status === "running")) return ":arrows_counterclockwise: Approved. Running the actions…";
  const done = mine.filter((r) => r.status === "done").length;
  const failed = mine.filter((r) => r.status === "failed").length;
  return `:white_check_mark: Approved. ${done} done${failed ? `, ${failed} failed (see above)` : ""}.`;
}

const footer = () =>
  context("Prototype on synthetic data. Nothing reaches the client, Linear or a teammate unless you approve it, except actions listed under `automation`.");

const actionsBlock = (cardId: number, elements: SlackBlock[]): SlackBlock => ({ type: "actions", block_id: `card_${cardId}`, elements });

function button(actionId: string, label: string, cardId: number, style?: "primary" | "danger"): SlackBlock {
  return {
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text: label },
    value: String(cardId),
    ...(style ? { style } : {}),
  };
}

/** Approve asks for confirmation and says what will happen, including anything the client will read. */
function approveButton(cardId: number, runnable: CardAction[]): SlackBlock {
  const n = runnable.length;
  const client = runnable.filter((r) => r.flags.includes("client_visible")).length;
  const text = `${n} action${n > 1 ? "s" : ""} will run now.${client ? ` ${client} of them ${client > 1 ? "post" : "posts"} text the client will read.` : ""}`;
  return {
    ...button(ACTION_APPROVE, `Approve ${n}`, cardId, "primary"),
    confirm: {
      title: { type: "plain_text", text: "Run the approved actions?" },
      text: { type: "plain_text", text },
      confirm: { type: "plain_text", text: "Approve" },
      deny: { type: "plain_text", text: "Cancel" },
    },
  };
}

/** Fields of each action type the PM may edit. Targets, issues and state changes are not editable. */
export const EDITABLE: Partial<Record<Action["type"], { key: string; label: string; max: number; multiline: boolean }[]>> = {
  link_reply_to_task: [{ key: "comment", label: "Comment", max: 3000, multiline: true }],
  create_issue: [
    { key: "title", label: "Title", max: 200, multiline: false },
    { key: "description", label: "Description", max: 3000, multiline: true },
  ],
  ask_client: [{ key: "text", label: "Text", max: 3000, multiline: true }],
  reply_to_client: [{ key: "text", label: "Text", max: 3000, multiline: true }],
  ask_engineer: [{ key: "text", label: "Text", max: 3000, multiline: true }],
  set_follow_up: [
    { key: "date", label: "Date (YYYY-MM-DD)", max: 10, multiline: false },
    { key: "what", label: "What is due", max: 3000, multiline: true },
  ],
  escalate_to_lead: [
    { key: "impact", label: "Impact", max: 3000, multiline: true },
    { key: "decision_needed", label: "Decision needed", max: 3000, multiline: true },
  ],
};

export const fieldBlockId = (rowId: number, key: string) => `a${rowId}_${key}`;

/** The Edit modal: the text of each proposed action, and which actions to include. */
export function editModal(view: CardView): Record<string, unknown> {
  const rows = view.actions.filter((r) => r.bucket === "approval" && r.status === "proposed");
  const option = (r: CardAction) => ({ text: { type: "plain_text", text: `${rows.indexOf(r) + 1}. ${(r.action as Action).type}` }, value: String(r.id) });
  const blocks: SlackBlock[] = [];
  rows.forEach((r, i) => {
    const a = r.action as Action;
    blocks.push(section(`*${i + 1}.* ${describeAction(a).title}`));
    for (const f of EDITABLE[a.type] ?? []) {
      blocks.push({
        type: "input",
        block_id: fieldBlockId(r.id, f.key),
        label: { type: "plain_text", text: f.label },
        element: {
          type: "plain_text_input",
          action_id: FIELD_INPUT,
          multiline: f.multiline,
          max_length: f.max,
          initial_value: String((a as Record<string, unknown>)[f.key] ?? "").slice(0, f.max),
        },
      });
    }
  });
  if (rows.length) {
    const included = rows.filter((r) => r.included);
    blocks.push({
      type: "input",
      block_id: INCLUDE_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Run these on Approve" },
      element: { type: "checkboxes", action_id: INCLUDE_INPUT, options: rows.map(option), ...(included.length ? { initial_options: included.map(option) } : {}) },
    });
  }
  blocks.push(context("Saving updates the card only. Nothing runs until you click Approve."));
  return {
    type: "modal",
    callback_id: MODAL_EDIT,
    private_metadata: String(view.card.id),
    title: { type: "plain_text", text: "Edit proposed actions" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

/** The Close request button, with the confirmation the plan asks for. */
export function closeRequestButton(requestId: number): SlackBlock {
  return {
    type: "button",
    action_id: ACTION_CLOSE_REQUEST,
    text: { type: "plain_text", text: "Close request" },
    value: String(requestId),
    confirm: {
      title: { type: "plain_text", text: "Close this request?" },
      text: { type: "plain_text", text: "Close it only when the action was done and the client has the outcome. Its open follow-ups are cancelled." },
      confirm: { type: "plain_text", text: "Close" },
      deny: { type: "plain_text", text: "Cancel" },
    },
  };
}
