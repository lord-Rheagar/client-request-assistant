import { type Http, ServiceError, request } from "../seed/http.ts";
import type { NotionPort } from "../seed/types.ts";

/**
 * Read-only views of Slack, Linear and Notion for the agent's tools. They have no write methods, so a tool
 * cannot change anything even by mistake (rule 1). Scope checks are done by the tools, using the config.
 */

export interface ThreadMessage {
  ts: string;
  /** ts of the thread's first message, or null for a top-level message. */
  threadTs: string | null;
  userId: string | null;
  /** Display name a bot posted under (seeded personas), when there is one. */
  username: string | null;
  isBot: boolean;
  text: string;
  replyCount: number;
}

export interface SlackReader {
  /** The whole thread the message belongs to, first message first. */
  thread(channel: string, ts: string): Promise<ThreadMessage[]>;
  /** Top-level messages before `beforeTs`, oldest first. */
  recent(channel: string, beforeTs: string, limit: number): Promise<ThreadMessage[]>;
}

export interface IssueSummary {
  identifier: string;
  title: string;
  description: string;
  state: string;
  dueDate: string | null;
  assignee: string | null;
  labels: string[];
  url: string | null;
}

export interface IssueDetail extends IssueSummary {
  teamKey: string;
  projectId: string | null;
  milestone: string | null;
  comments: { author: string | null; body: string; createdAt: string }[];
  relations: { type: string; identifier: string }[];
}

export interface LinearReader {
  /** Issues in the team, limited to the project when one is given. Archived issues are left out. */
  issuesInScope(scope: { teamKey: string; projectId?: string }): Promise<IssueSummary[]>;
  /** One issue by identifier (e.g. TIC-32), or null when it does not exist. */
  issue(identifier: string): Promise<IssueDetail | null>;
}

export type NotionReader = Pick<NotionPort, "pageTitle" | "childPages" | "blocks">;

export interface Readers {
  slack: SlackReader;
  linear: LinearReader;
  notion: NotionReader;
}

// ------------------------------------------------------------------ Slack

export function slackReader(h: Http, token: string): SlackReader {
  async function api(method: string, params: Record<string, string>): Promise<any> {
    const r = await request(h, `https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    if (r.body?.ok) return r.body;
    const code = r.body?.error ?? `http_${r.status}`;
    if (code === "missing_scope") throw new ServiceError("Slack", `${method} needs the scope "${r.body?.needed ?? "?"}".`);
    throw new ServiceError("Slack", `${method} failed: ${code}`);
  }

  const toMessage = (m: any): ThreadMessage => ({
    ts: m.ts,
    threadTs: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null,
    userId: m.user ?? null,
    username: m.username ?? m.user_profile?.display_name ?? null,
    isBot: Boolean(m.bot_id) && !m.user,
    text: m.text ?? "",
    replyCount: m.reply_count ?? 0,
  });

  const replies = async (channel: string, ts: string) =>
    ((await api("conversations.replies", { channel, ts, limit: "200" })).messages ?? []) as any[];

  return {
    async thread(channel, ts) {
      let msgs = await replies(channel, ts);
      // Asked with a reply's ts, Slack returns only that reply: ask again with its thread's first message.
      const root = msgs[0]?.thread_ts;
      if (root && root !== msgs[0].ts) msgs = await replies(channel, root);
      return msgs.map(toMessage);
    },
    async recent(channel, beforeTs, limit) {
      const b = await api("conversations.history", { channel, latest: beforeTs, inclusive: "false", limit: String(limit) });
      return ((b.messages ?? []) as any[]).filter((m) => !m.subtype || m.subtype === "bot_message" || m.subtype === "thread_broadcast").reverse().map(toMessage);
    },
  };
}

// ------------------------------------------------------------------ Linear

const SUMMARY_FIELDS = "identifier title description dueDate url state{ name } assignee{ name } labels{ nodes{ name } }";

export function linearReader(h: Http, apiKey: string): LinearReader {
  async function gql(query: string, variables: Record<string, unknown>): Promise<any> {
    const r = await request(h, "https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const err = r.body?.errors?.[0];
    if (err) {
      // Linear answers an unknown identifier with an "Entity not found" error.
      if (/not found/i.test(String(err.message)) || err.extensions?.code === "INVALID_INPUT") return null;
      throw new ServiceError("Linear", String(err.message ?? "unknown GraphQL error"));
    }
    if (r.status !== 200 || !r.body?.data) throw new ServiceError("Linear", `unexpected answer (HTTP ${r.status})`);
    return r.body.data;
  }

  const summary = (n: any): IssueSummary => ({
    identifier: n.identifier,
    title: n.title,
    description: n.description ?? "",
    state: n.state?.name ?? "",
    dueDate: n.dueDate ?? null,
    assignee: n.assignee?.name ?? null,
    labels: (n.labels?.nodes ?? []).map((l: { name: string }) => l.name),
    url: n.url ?? null,
  });

  return {
    async issuesInScope({ teamKey, projectId }) {
      const filter: Record<string, unknown> = { team: { key: { eq: teamKey } } };
      if (projectId) filter.project = { id: { eq: projectId } };
      const out: IssueSummary[] = [];
      let after: string | null = null;
      do {
        const d: any = await gql(
          `query($filter:IssueFilter,$after:String){ issues(filter:$filter, first:100, after:$after){
             nodes{ ${SUMMARY_FIELDS} } pageInfo{ hasNextPage endCursor } } }`,
          { filter, after },
        );
        if (!d) throw new ServiceError("Linear", `team ${teamKey} not found`);
        out.push(...d.issues.nodes.map(summary));
        after = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : null;
      } while (after);
      return out;
    },

    async issue(identifier) {
      const d = await gql(
        `query($id:String!){ issue(id:$id){ ${SUMMARY_FIELDS} team{ key } project{ id } projectMilestone{ name }
           comments{ nodes{ body createdAt user{ name } } }
           relations{ nodes{ type relatedIssue{ identifier } } } } }`,
        { id: identifier },
      );
      const n = d?.issue;
      if (!n) return null;
      return {
        ...summary(n),
        teamKey: n.team?.key ?? "",
        projectId: n.project?.id ?? null,
        milestone: n.projectMilestone?.name ?? null,
        comments: (n.comments?.nodes ?? []).map((c: any) => ({ author: c.user?.name ?? null, body: c.body ?? "", createdAt: c.createdAt })),
        relations: (n.relations?.nodes ?? []).map((r: any) => ({ type: r.type, identifier: r.relatedIssue?.identifier })),
      };
    },
  };
}
