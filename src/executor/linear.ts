import { type Http, ServiceError, request } from "../seed/http.ts";

/**
 * The only code that writes to Linear on behalf of the agent. It is used by the executor, never by the
 * model's tools (rule 1). Each method does one GraphQL call so a failure points at one write.
 */

export interface IssueRef {
  id: string;
  identifier: string;
  url: string | null;
  teamId: string;
  teamKey: string;
  projectId: string | null;
}

export interface LinearWriter {
  /** The issue's internal ids, or null when no issue has this identifier. */
  issue(identifier: string): Promise<IssueRef | null>;
  /** The team's workflow state with this exact name, or null. */
  stateId(teamId: string, name: string): Promise<string | null>;
  teamId(key: string): Promise<string | null>;
  comment(issueId: string, body: string): Promise<{ id: string; url: string | null }>;
  update(issueId: string, input: { stateId?: string; dueDate?: string; description?: string; assigneeId?: string }): Promise<void>;
  create(input: { teamId: string; projectId?: string; title: string; description: string }): Promise<{ identifier: string; url: string | null }>;
}

export function linearWriter(h: Http, apiKey: string): LinearWriter {
  async function gql(query: string, variables: Record<string, unknown>): Promise<any> {
    const r = await request(h, "https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const err = r.body?.errors?.[0];
    if (err) {
      if (/not found/i.test(String(err.message))) return null;
      throw new ServiceError("Linear", String(err.message ?? "unknown GraphQL error"));
    }
    if (r.status !== 200 || !r.body?.data) throw new ServiceError("Linear", `unexpected answer (HTTP ${r.status})`);
    return r.body.data;
  }

  return {
    async issue(identifier) {
      const d = await gql(`query($id:String!){ issue(id:$id){ id identifier url team{ id key } project{ id } } }`, { id: identifier });
      const n = d?.issue;
      if (!n) return null;
      return { id: n.id, identifier: n.identifier, url: n.url ?? null, teamId: n.team.id, teamKey: n.team.key, projectId: n.project?.id ?? null };
    },

    async stateId(teamId, name) {
      const d = await gql(`query($id:String!){ team(id:$id){ states{ nodes{ id name } } } }`, { id: teamId });
      const hit = (d?.team?.states?.nodes ?? []).find((s: { name: string }) => s.name.toLowerCase() === name.trim().toLowerCase());
      return hit?.id ?? null;
    },

    async teamId(key) {
      const d = await gql(`query($key:String!){ teams(filter:{key:{eq:$key}}){ nodes{ id } } }`, { key });
      return d?.teams?.nodes?.[0]?.id ?? null;
    },

    async comment(issueId, body) {
      const d = await gql(`mutation($input:CommentCreateInput!){ commentCreate(input:$input){ success comment{ id url } } }`, {
        input: { issueId, body },
      });
      if (!d?.commentCreate?.success) throw new ServiceError("Linear", "Could not add the comment.");
      return { id: d.commentCreate.comment.id, url: d.commentCreate.comment.url ?? null };
    },

    async update(issueId, input) {
      const d = await gql(`mutation($id:String!,$input:IssueUpdateInput!){ issueUpdate(id:$id, input:$input){ success } }`, { id: issueId, input });
      if (!d?.issueUpdate?.success) throw new ServiceError("Linear", "Could not update the issue.");
    },

    async create(input) {
      const d = await gql(`mutation($input:IssueCreateInput!){ issueCreate(input:$input){ success issue{ identifier url } } }`, { input });
      if (!d?.issueCreate?.success) throw new ServiceError("Linear", `Could not create the issue "${input.title}".`);
      return { identifier: d.issueCreate.issue.identifier, url: d.issueCreate.issue.url ?? null };
    },
  };
}
