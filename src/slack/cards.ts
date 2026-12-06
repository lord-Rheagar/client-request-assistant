import type { Card } from "../store/store.ts";

export const ACTION_APPROVE = "card_approve";
export const ACTION_EDIT = "card_edit";
export const ACTION_REJECT = "card_reject";
export const MODAL_EDIT = "card_edit_submit";
export const SHORTCUT_ID = "send_to_assistant";
export const EDIT_BLOCK = "draft_block";
export const EDIT_INPUT = "draft_input";

export const SKELETON_DRAFT = "(Placeholder draft. From phase 4 the agent writes this from the thread, Linear and Notion.)";
const MAX_QUOTE = 2000;

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

/**
 * Message text is untrusted. It is shown quoted, with broadcast mentions flattened to plain text
 * so a client's message cannot make the card ping anyone, and cut to a safe length.
 */
export function quoteMessage(text: string): string {
  const flat = text.replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, "@$1");
  const cut = flat.length > MAX_QUOTE ? `${flat.slice(0, MAX_QUOTE)}… (cut)` : flat;
  return cut
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

const STATUS_LINE: Record<Exclude<Card["status"], "open">, string> = {
  approved: ":white_check_mark: Approve was clicked and logged.",
  rejected: ":no_entry_sign: Reject was clicked and logged.",
};

/** The DM the PM sees. While the card is open it has buttons; afterwards it shows the outcome. */
export function renderCard(card: Card): { text: string; blocks: SlackBlock[] } {
  const who = !card.author
    ? "someone"
    : /^[UW][A-Z0-9]{6,}$/.test(card.author)
      ? `<@${card.author}>`
      : `*${card.author.replace(/[*_~`<>&]/g, "")}*`;
  const link = card.permalink ? ` · <${card.permalink}|open in Slack>` : "";
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: "New client message (skeleton card)" } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `From ${who} in <#${card.channel}>${link}` }],
    },
    { type: "section", text: { type: "mrkdwn", text: quoteMessage(card.text) } },
    { type: "section", text: { type: "mrkdwn", text: `*Draft*\n${card.draft}` } },
  ];

  if (card.status === "open") {
    blocks.push({
      type: "actions",
      block_id: `card_${card.id}`,
      elements: [
        button(ACTION_APPROVE, "Approve", card.id, "primary"),
        button(ACTION_EDIT, "Edit", card.id),
        button(ACTION_REJECT, "Reject", card.id, "danger"),
      ],
    });
  } else {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: STATUS_LINE[card.status] }] });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: "Prototype, phase 2 skeleton. The buttons are logged only. Nothing is sent, created or changed in Slack, Linear or Notion.",
      },
    ],
  });

  return { text: `New client message in <#${card.channel}>`, blocks };
}

function button(actionId: string, label: string, cardId: number, style?: "primary" | "danger"): SlackBlock {
  return {
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text: label },
    value: String(cardId),
    ...(style ? { style } : {}),
  };
}

/** The Edit modal. The card id travels in private_metadata so the submit knows which card it is. */
export function editModal(card: Card): Record<string, unknown> {
  return {
    type: "modal",
    callback_id: MODAL_EDIT,
    private_metadata: String(card.id),
    title: { type: "plain_text", text: "Edit draft" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: EDIT_BLOCK,
        label: { type: "plain_text", text: "Draft" },
        element: {
          type: "plain_text_input",
          action_id: EDIT_INPUT,
          multiline: true,
          max_length: 2000,
          initial_value: card.draft,
        },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Saving updates the card only. Nothing is sent to the client." }],
      },
    ],
  };
}
