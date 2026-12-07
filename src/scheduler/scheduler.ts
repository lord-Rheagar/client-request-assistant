import { type Http, request } from "../seed/http.ts";
import type { Deps } from "../slack/handlers.ts";
import { closeRequestButton, quoteMessage, safe, type SlackBlock } from "../slack/cards.ts";
import { publishHomes } from "../slack/home.ts";

/**
 * Follow-through (build plan 6): reminders when an agreed follow-up is due, and a connection heartbeat.
 * Both are plain functions of the store and a clock, so a test, `npm run tick` and the running app call
 * the same code. The app calls them on a timer.
 */

/** YYYY-MM-DD and hour in the machine's local time, the time the PM works in. */
export const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Sends the PM a DM for each open follow-up that is due: its date has passed, or it is today and the
 * configured reminder hour has come. A follow-up whose request is no longer open is cancelled instead.
 * Each follow-up is reminded once.
 */
export async function sendDueReminders(deps: Deps, now: Date = new Date()): Promise<{ sent: number[]; cancelled: number[] }> {
  const today = localDay(now);
  const hourReached = now.getHours() >= deps.config.follow_up_reminder_hour;
  const sent: number[] = [];
  const cancelled: number[] = [];
  const pms = new Set<string>();

  for (const f of deps.store.followUps().filter((x) => x.status === "open")) {
    const due = f.dueDate < today || (f.dueDate === today && hourReached);
    if (!due) continue;
    const card = deps.store.getCard(f.cardId);
    const req = deps.store.requestForCard(f.cardId);
    if (!card || (req && req.status !== "open")) {
      if (deps.store.settleFollowUp(f.id, "cancelled")) {
        cancelled.push(f.id);
        deps.store.audit({ cardId: f.cardId, kind: "follow_up_cancelled", detail: { followUp: f.id, why: card ? `request ${req!.status}` : "card gone" } });
      }
      continue;
    }
    // Claim first: a second scheduler (or a tick while the app runs) cannot send the same reminder.
    if (!deps.store.settleFollowUp(f.id, "reminded")) continue;

    const messages = req ? deps.store.requestMessages(req.id) : [];
    const last = messages.at(-1);
    const lastAction = deps.store
      .auditLog({ cardId: card.id })
      .filter((e) => e.kind === "write" && (e.detail as { ok: boolean }).ok)
      .at(-1);
    const lines = [
      `:alarm_clock: *Follow-up due ${f.dueDate}*${f.issue ? ` (${safe(f.issue)})` : ""}`,
      quoteMessage(f.what, 1500),
      req ? `Request #${req.id}${req.issue ? ` · ${safe(req.issue)}` : ""}${req.summary ? `: ${safe(req.summary.slice(0, 300))}` : ""}` : null,
      last ? `*Last message in the thread* (${last.author ? (/^[UW][A-Z0-9]{6,}$/.test(last.author) ? `<@${last.author}>` : safe(last.author)) : "someone"}):\n${quoteMessage(last.text, 500)}` : null,
      lastAction ? `*Last action:* ${safe(String((lastAction.detail as { result: string }).result))} (${lastAction.at.slice(0, 16).replace("T", " ")} UTC)` : null,
      card.permalink ? `<${card.permalink}|Open the client thread>` : null,
    ].filter(Boolean);
    const blocks: SlackBlock[] = [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n").slice(0, 2900) } }];
    if (req) {
      blocks.push({
        type: "actions",
        elements: [closeRequestButton(req.id)],
      });
    }
    try {
      await deps.slack.postMessage({ channel: card.pmUserId, text: `Follow-up due ${f.dueDate}: ${f.what.slice(0, 150)}`, blocks });
      sent.push(f.id);
      pms.add(card.pmUserId);
      deps.store.audit({ channel: card.channel, messageTs: card.messageTs, cardId: card.id, kind: "reminder_sent", detail: { followUp: f.id, due: f.dueDate, to: card.pmUserId } });
      deps.log("reminder sent", { followUp: f.id, cardId: card.id });
    } catch (e) {
      deps.store.audit({ cardId: card.id, kind: "reminder_failed", detail: { followUp: f.id, error: String(e) } });
      deps.log("reminder failed", { followUp: f.id, error: String(e) });
    }
  }
  if (sent.length || cancelled.length) await publishHomes(deps);
  return { sent, cancelled };
}

// ------------------------------------------------------------------ heartbeat

export interface HealthCheck {
  service: string;
  /** Throws (or rejects) when the service is not usable. */
  run(now: Date): Promise<void>;
}

/** Socket Mode state, kept up to date by the app from the socket client's events. */
export interface SocketState {
  connected: boolean;
  /** When the connection dropped, while it is down. */
  disconnectedSince: Date | null;
}

/** How long Socket Mode may be down before the PM is told; Bolt reconnects by itself after short drops. */
export const SOCKET_GRACE_MS = 2 * 60_000;

export function socketCheck(state: SocketState | null, graceMs = SOCKET_GRACE_MS): HealthCheck {
  return {
    service: "Slack events (Socket Mode)",
    async run(now) {
      // Fail closed: if the app cannot watch the connection, say so instead of reporting it healthy.
      if (!state) throw new Error("the app cannot observe the Socket Mode connection");
      if (state.connected) return;
      if (!state.disconnectedSince) throw new Error("never connected");
      const down = now.getTime() - state.disconnectedSince.getTime();
      if (down > graceMs) throw new Error(`disconnected for ${Math.round(down / 60_000)} minutes`);
    },
  };
}

/** Light read-only calls to each service: one request each. */
export function serviceChecks(h: Http, keys: { slackBotToken: string; linearApiKey: string; notionToken: string; openRouterKey: string }): HealthCheck[] {
  const t = 15_000;
  return [
    {
      service: "Slack",
      async run() {
        const r = await request(h, "https://slack.com/api/auth.test", { method: "POST", headers: { Authorization: `Bearer ${keys.slackBotToken}` } }, t);
        if (!r.body?.ok) throw new Error(r.body?.error ?? `HTTP ${r.status}`);
      },
    },
    {
      service: "Linear",
      async run() {
        const r = await request(
          h,
          "https://api.linear.app/graphql",
          { method: "POST", headers: { Authorization: keys.linearApiKey, "Content-Type": "application/json" }, body: JSON.stringify({ query: "{ viewer { id } }" }) },
          t,
        );
        if (r.status !== 200 || !r.body?.data?.viewer) throw new Error(r.body?.errors?.[0]?.message ?? `HTTP ${r.status}`);
      },
    },
    {
      service: "Notion",
      async run() {
        const r = await request(h, "https://api.notion.com/v1/users/me", { headers: { Authorization: `Bearer ${keys.notionToken}`, "Notion-Version": "2022-06-28" } }, t);
        if (r.status !== 200) throw new Error(r.body?.message ?? `HTTP ${r.status}`);
      },
    },
    {
      service: "OpenRouter",
      async run() {
        const r = await request(h, "https://openrouter.ai/api/v1/auth/key", { headers: { Authorization: `Bearer ${keys.openRouterKey}` } }, t);
        if (r.status !== 200) throw new Error(r.body?.error?.message ?? `HTTP ${r.status}`);
      },
    },
  ];
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);

/**
 * Runs every check. When a service goes from working to failing, every PM gets one DM telling them to watch
 * the client channel by hand; when it works again, one DM says so. State is kept in the store, so the alert
 * goes once per outage even across restarts.
 */
export async function heartbeat(deps: Deps, checks: HealthCheck[], now: Date = new Date()): Promise<{ failing: string[]; alerted: string[]; recovered: string[] }> {
  const pms = [...new Set(deps.config.engagements.map((e) => e.pm_slack_user_id))];
  const results = await Promise.all(
    checks.map(async (c) => {
      try {
        await c.run(now);
        return { service: c.service, error: null as string | null };
      } catch (e) {
        return { service: c.service, error: short(e) };
      }
    }),
  );

  const dm = async (text: string) => {
    let ok = false;
    for (const pm of pms) {
      try {
        await deps.slack.postMessage({ channel: pm, text });
        ok = true;
      } catch (e) {
        deps.log("heartbeat DM failed", { error: short(e) });
      }
    }
    return ok;
  };

  const failing: string[] = [];
  const alerted: string[] = [];
  const recovered: string[] = [];
  for (const r of results) {
    const prev = deps.store.getHealth(r.service);
    if (r.error) {
      failing.push(r.service);
      const since = prev && !prev.ok ? prev.since : now.toISOString();
      let didAlert = prev ? !prev.ok && prev.alerted : false;
      if (!didAlert) {
        didAlert = await dm(
          `:warning: *${r.service}* is not working (${safe(r.error)}). The assistant may miss client messages or fail to act on them: check the client channel by hand until you get the all-clear.`,
        );
        if (didAlert) alerted.push(r.service);
        deps.store.audit({ kind: "heartbeat_alert", detail: { service: r.service, error: r.error, delivered: didAlert } });
      }
      deps.store.setHealth({ service: r.service, ok: false, since, detail: r.error, alerted: didAlert });
    } else {
      if (prev && !prev.ok) {
        if (prev.alerted) {
          await dm(`:white_check_mark: *${r.service}* works again (down since ${prev.since.slice(0, 16).replace("T", " ")} UTC). Check the client channel for messages that arrived meanwhile.`);
          recovered.push(r.service);
        }
        deps.store.audit({ kind: "heartbeat_recovered", detail: { service: r.service, downSince: prev.since } });
      }
      deps.store.setHealth({ service: r.service, ok: true, since: prev?.ok ? prev.since : now.toISOString(), detail: null, alerted: false });
    }
  }
  if (alerted.length || recovered.length) await publishHomes(deps);
  if (failing.length) deps.log("heartbeat: failing", { failing });
  return { failing, alerted, recovered };
}
