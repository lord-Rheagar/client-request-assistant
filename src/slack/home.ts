import { closeRequestButton, type SlackBlock } from "./cards.ts";
import type { Deps } from "./handlers.ts";

/**
 * The App Home tab (build plan 7.4): open requests, cards waiting for approval, follow-ups, and connection
 * health. It is published whenever something changes, so it needs no extra event subscription.
 */

const MAX_ROWS = 15;
const safe = (s: string) => s.replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, "@$1").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const section = (text: string): SlackBlock => ({ type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } });
const context = (text: string): SlackBlock => ({ type: "context", elements: [{ type: "mrkdwn", text: text.slice(0, 2900) }] });

export function homeView(deps: Pick<Deps, "store" | "config">, pmUserId: string): Record<string, unknown> {
  const engagements = new Set(deps.config.engagements.filter((e) => e.pm_slack_user_id === pmUserId).map((e) => e.name));
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: "Client Request Assistant" } },
    context("Prototype on synthetic data. Cards arrive in the Messages tab; this page lists what is still open."),
  ];

  const health = deps.store.allHealth();
  const down = health.filter((h) => !h.ok);
  blocks.push(
    section(
      health.length === 0
        ? ":grey_question: Connections not checked yet."
        : down.length
          ? `:warning: *Not working:* ${down.map((h) => `${h.service} (${safe(h.detail ?? "error")})`).join(", ")}. Watch the client channel by hand.`
          : `:white_check_mark: Slack, Linear, Notion and OpenRouter answered at the last check (${health[0]!.checkedAt.slice(11, 16)} UTC).`,
    ),
  );

  const cards = deps.store.openCards().filter((c) => engagements.has(c.engagement));
  blocks.push({ type: "divider" }, section(`*Waiting for your approval* (${cards.length})`));
  if (!cards.length) blocks.push(context("Nothing waiting."));
  for (const c of cards.slice(0, MAX_ROWS)) {
    blocks.push(section(`Card #${c.id}: ${safe(cut(c.draft, 200))}${c.permalink ? ` · <${c.permalink}|message>` : ""}`));
  }

  const reqs = deps.store.requests({ status: "open" }).filter((r) => engagements.has(r.engagement));
  blocks.push({ type: "divider" }, section(`*Open requests* (${reqs.length})`));
  if (!reqs.length) blocks.push(context("No open requests."));
  for (const r of reqs.slice(0, MAX_ROWS)) {
    const n = deps.store.requestMessages(r.id).length;
    blocks.push({
      ...section(
        `*#${r.id}*${r.issue ? ` · ${r.issue}` : ""}: ${safe(cut(r.summary ?? "(no summary yet)", 220))}\n` +
          `_${n} message${n === 1 ? "" : "s"} · updated ${r.updatedAt.slice(0, 16).replace("T", " ")} UTC${r.permalink ? ` · <${r.permalink}|thread>` : ""}_`,
      ),
      accessory: closeRequestButton(r.id),
    });
  }

  const fus = deps.store
    .followUps()
    .filter((f) => f.status === "open")
    .filter((f) => {
      const c = deps.store.getCard(f.cardId);
      return c && engagements.has(c.engagement);
    });
  blocks.push({ type: "divider" }, section(`*Follow-ups* (${fus.length})`));
  if (!fus.length) blocks.push(context("No follow-ups set."));
  for (const f of fus.slice(0, MAX_ROWS)) {
    const r = deps.store.requestForCard(f.cardId);
    blocks.push(section(`*${f.dueDate}*: ${safe(cut(f.what, 250))}${r ? ` _(request #${r.id})_` : ""}`));
  }

  return { type: "home", blocks: blocks.slice(0, 100) };
}

/** Publishes the Home tab for every PM. Failures are logged, never thrown: the Home tab is a convenience. */
export async function publishHomes(deps: Deps): Promise<void> {
  for (const pm of new Set(deps.config.engagements.map((e) => e.pm_slack_user_id))) {
    try {
      await deps.slack.publishHome(pm, homeView(deps, pm));
    } catch (e) {
      deps.log("home publish failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
}
