import { type Http, ServiceError, request } from "./http.ts";
import type { SlackMessage, SlackPort } from "./types.ts";

/** Slack allows about one message per second per channel. */
const POST_PAUSE_MS = 1100;

/** Message subtypes that are the app's own messages. Anything else with a subtype is a system message. */
const KEEP_SUBTYPES = new Set([undefined, "bot_message", "thread_broadcast"]);

/**
 * `pauseMs` is the minimum gap after each post (Slack's rate limit). Each message may ask for a longer
 * `waitMs` so the channel fills at a human pace; `fast` ignores that extra wait.
 *
 * `userTokens` are the personas' own tokens (SLACK_USER_TOKEN_*). demo-say posts with them, and the bot
 * cannot delete those posts (cant_delete_message), so reset deletes each with its author's token.
 */
export function slackPort(h: Http, token: string, pauseMs = POST_PAUSE_MS, fast = false, userTokens: readonly string[] = []): SlackPort {
  async function api(method: string, params: Record<string, string> = {}, allow: string[] = [], as = token): Promise<any> {
    const r = await request(h, `https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    const body = r.body;
    if (body?.ok) return body;
    const code: string = body?.error ?? `http_${r.status}`;
    if (allow.includes(code)) return body;
    if (code === "missing_scope") {
      throw new ServiceError("Slack", `${method} needs the scope "${body?.needed ?? "?"}". Add it under OAuth & Permissions and reinstall the app (see slack-manifest.yaml).`);
    }
    throw new ServiceError("Slack", `${method} failed: ${code}`);
  }

  /** Slack user id -> that person's token, learned once with auth.test. */
  let owners: Promise<Map<string, string>> | null = null;
  const ownerTokens = () =>
    (owners ??= (async () => {
      const map = new Map<string, string>();
      for (const t of userTokens) {
        const who = await api("auth.test", {}, ["invalid_auth", "token_revoked", "account_inactive"], t);
        if (who.ok && who.user_id) map.set(who.user_id, t);
      }
      return map;
    })());

  async function pages(method: string, params: Record<string, string>, pick: (b: any) => any[]): Promise<any[]> {
    const out: any[] = [];
    let cursor = "";
    do {
      const body = await api(method, cursor ? { ...params, cursor } : params);
      out.push(...pick(body));
      cursor = body.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return out;
  }

  const toMessage = (m: any, parentTs: string | null): SlackMessage => ({
    ts: m.ts,
    threadTs: parentTs,
    author: m.username ?? m.user ?? "unknown",
    isBot: Boolean(m.bot_id),
    userId: m.user ?? null,
    text: m.text ?? "",
    reactions: (m.reactions ?? []).map((r: { name: string }) => r.name),
  });

  return {
    async ensureChannel(name) {
      const made = await api("conversations.create", { name, is_private: "false" }, ["name_taken"]);
      if (made.ok) return { id: made.channel.id, name: made.channel.name };

      const all = await pages("conversations.list", { types: "public_channel", exclude_archived: "true", limit: "200" }, (b) => b.channels ?? []);
      const found = all.find((c: any) => c.name === name);
      if (!found) throw new ServiceError("Slack", `The channel #${name} exists but is private or archived, so the seed cannot use it. Rename or delete it.`);
      if (!found.is_member) await api("conversations.join", { channel: found.id });
      return { id: found.id, name: found.name };
    },

    async findUsers(names) {
      const members = await pages("users.list", { limit: "200" }, (b) => b.members ?? []);
      const out = new Map<string, string>();
      for (const want of names.map((n) => n.toLowerCase())) {
        const hit = members.find((u: any) => {
          if (u.deleted || u.is_bot || u.id === "USLACKBOT") return false;
          const labels = [u.real_name, u.profile?.display_name, u.profile?.real_name].filter(Boolean).map((s: string) => s.toLowerCase());
          return labels.some((l) => l === want || l.startsWith(`${want} `));
        });
        if (hit) out.set(want, hit.id);
      }
      return out;
    },

    async invite(channelId, userId) {
      await api("conversations.invite", { channel: channelId, users: userId }, ["already_in_channel", "cant_invite_self"]);
    },

    async messages(channelId) {
      const top = await pages("conversations.history", { channel: channelId, limit: "200" }, (b) => b.messages ?? []);
      const out: SlackMessage[] = [];
      for (const m of top.reverse()) {
        if (m.thread_ts && m.thread_ts !== m.ts) continue; // a reply shown in the channel: read it with its thread
        if (!KEEP_SUBTYPES.has(m.subtype)) continue;
        out.push(toMessage(m, null));
        if (m.reply_count > 0) {
          const replies = await pages("conversations.replies", { channel: channelId, ts: m.ts, limit: "200" }, (b) => b.messages ?? []);
          for (const r of replies) {
            if (r.ts === m.ts || !KEEP_SUBTYPES.has(r.subtype)) continue;
            out.push(toMessage(r, m.ts));
          }
        }
      }
      return out;
    },

    async post(channelId, m) {
      const params: Record<string, string> = {
        channel: channelId,
        text: m.text,
        username: m.author,
        unfurl_links: "false",
        unfurl_media: "false",
      };
      if (m.icon) params.icon_emoji = m.icon;
      if (m.threadTs) params.thread_ts = m.threadTs;
      const body = await api("chat.postMessage", params);
      await h.sleep(pauseMs);
      if (!fast && m.waitMs) await h.sleep(m.waitMs);
      return body.ts as string;
    },

    async update(channelId, ts, text) {
      await api("chat.update", { channel: channelId, ts, text });
      await h.sleep(pauseMs);
    },

    async react(channelId, ts, name) {
      await api("reactions.add", { channel: channelId, timestamp: ts, name }, ["already_reacted"]);
    },

    async remove(channelId, ts, userId) {
      const r = await api("chat.delete", { channel: channelId, ts }, ["message_not_found", "cant_delete_message"]);
      if (r.ok || r.error === "message_not_found") return;
      const own = userId ? (await ownerTokens()).get(userId) : undefined;
      if (!own) {
        throw new ServiceError(
          "Slack",
          `chat.delete failed: cant_delete_message. Message ${ts} was posted from a person's account${userId ? ` (${userId})` : ""}; set that person's SLACK_USER_TOKEN_<NAME> in .env so reset can delete it, or delete it in Slack.`,
        );
      }
      await api("chat.delete", { channel: channelId, ts }, ["message_not_found"], own);
    },
  };
}
