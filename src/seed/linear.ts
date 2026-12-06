import { type Http, ServiceError, request } from "./http.ts";
import type { IssueInput, LinearIssue, LinearPort, LinearState } from "./types.ts";

export function linearPort(h: Http, apiKey: string): LinearPort {
  async function gql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
    const r = await request(h, "https://api.linear.app/graphql", {
      method: "POST",
      // Personal API keys are sent as-is, without "Bearer".
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (r.body?.errors?.length) {
      throw new ServiceError("Linear", String(r.body.errors[0]?.message ?? "unknown GraphQL error"));
    }
    if (r.status !== 200 || !r.body?.data) throw new ServiceError("Linear", `unexpected answer (HTTP ${r.status})`);
    return r.body.data;
  }

  const patchToInput = (p: Partial<IssueInput>) => ({
    ...(p.title !== undefined && { title: p.title }),
    ...(p.description !== undefined && { description: p.description }),
    ...(p.stateId !== undefined && { stateId: p.stateId }),
    ...(p.assigneeId !== undefined && { assigneeId: p.assigneeId }),
    ...(p.dueDate !== undefined && { dueDate: p.dueDate }),
    ...(p.labelIds !== undefined && { labelIds: p.labelIds }),
  });

  return {
    async ensureTeam(key, name) {
      const found = await gql("query($key:String!){ teams(filter:{key:{eq:$key}}){ nodes{ id key } } }", { key });
      const team = found.teams.nodes[0];
      if (team) return team;
      const made = await gql("mutation($input:TeamCreateInput!){ teamCreate(input:$input){ success team{ id key } } }", { input: { key, name } });
      if (!made.teamCreate?.success) throw new ServiceError("Linear", `Could not create team ${key}. Create it in Linear (Settings > Teams) and run again.`);
      return made.teamCreate.team;
    },

    async states(teamId) {
      const d = await gql("query($id:String!){ team(id:$id){ states{ nodes{ id name type position } } } }", { id: teamId });
      return d.team.states.nodes as LinearState[];
    },

    async ensureState(teamId, name, type) {
      const existing = (await this.states(teamId)).find((s) => s.name === name);
      if (existing) return existing;
      const made = await gql(
        "mutation($input:WorkflowStateCreateInput!){ workflowStateCreate(input:$input){ success workflowState{ id name type position } } }",
        { input: { teamId, name, type, color: "#f2c94c" } },
      );
      if (!made.workflowStateCreate?.success) throw new ServiceError("Linear", `Could not create the workflow state "${name}".`);
      return made.workflowStateCreate.workflowState;
    },

    async ensureLabel(teamId, name) {
      const d = await gql("query($id:String!){ team(id:$id){ labels(first:100){ nodes{ id name } } } }", { id: teamId });
      const existing = d.team.labels.nodes.find((l: { name: string }) => l.name === name);
      if (existing) return existing;
      const made = await gql(
        "mutation($input:IssueLabelCreateInput!){ issueLabelCreate(input:$input){ success issueLabel{ id name } } }",
        { input: { teamId, name, color: "#8b8fa3" } },
      );
      if (!made.issueLabelCreate?.success) throw new ServiceError("Linear", `Could not create the label "${name}".`);
      return made.issueLabelCreate.issueLabel;
    },

    async ensureProject(teamId, name, description) {
      const d = await gql("query($name:String!){ projects(filter:{name:{eq:$name}}){ nodes{ id name } } }", { name });
      const found = d.projects.nodes[0];
      if (found) return found;
      const made = await gql(
        "mutation($input:ProjectCreateInput!){ projectCreate(input:$input){ success project{ id name } } }",
        { input: { name, description, teamIds: [teamId] } },
      );
      if (!made.projectCreate?.success) throw new ServiceError("Linear", `Could not create the project "${name}".`);
      return made.projectCreate.project;
    },

    async findUsers(names) {
      const d = await gql("query{ users(first:100){ nodes{ id name displayName active } } }");
      const out = new Map<string, string>();
      for (const want of names.map((n) => n.toLowerCase())) {
        const hit = d.users.nodes.find((u: any) => {
          if (!u.active) return false;
          const labels = [u.name, u.displayName].filter(Boolean).map((s: string) => s.toLowerCase());
          return labels.some((l) => l === want || l.startsWith(`${want} `));
        });
        if (hit) out.set(want, hit.id);
      }
      return out;
    },

    async issues(projectId) {
      const out: LinearIssue[] = [];
      let after: string | null = null;
      do {
        const d: any = await gql(
          `query($id:String!,$after:String){ project(id:$id){ issues(first:50, after:$after){
             nodes{ id identifier title description dueDate state{ name } assignee{ id }
                    labels{ nodes{ name } } comments{ nodes{ id body } } }
             pageInfo{ hasNextPage endCursor } } } }`,
          { id: projectId, after },
        );
        const conn = d.project.issues;
        for (const n of conn.nodes) {
          out.push({
            id: n.id,
            identifier: n.identifier,
            title: n.title,
            description: n.description ?? "",
            state: n.state.name,
            dueDate: n.dueDate ?? null,
            assigneeId: n.assignee?.id ?? null,
            labels: n.labels.nodes.map((l: { name: string }) => l.name),
            comments: n.comments.nodes,
          });
        }
        after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
      } while (after);
      return out;
    },

    async createIssue(i) {
      const d = await gql("mutation($input:IssueCreateInput!){ issueCreate(input:$input){ success issue{ id identifier } } }", {
        input: { teamId: i.teamId, projectId: i.projectId, ...patchToInput(i) },
      });
      if (!d.issueCreate?.success) throw new ServiceError("Linear", `Could not create the issue "${i.title}".`);
      return d.issueCreate.issue;
    },

    async updateIssue(id, patch) {
      const d = await gql("mutation($id:String!,$input:IssueUpdateInput!){ issueUpdate(id:$id, input:$input){ success } }", {
        id,
        input: patchToInput(patch),
      });
      if (!d.issueUpdate?.success) throw new ServiceError("Linear", `Could not update issue ${id}.`);
    },

    async archiveIssue(id) {
      const d = await gql("mutation($id:String!){ issueArchive(id:$id){ success } }", { id });
      if (!d.issueArchive?.success) throw new ServiceError("Linear", `Could not archive issue ${id}.`);
    },

    async deleteComment(id) {
      const d = await gql("mutation($id:String!){ commentDelete(id:$id){ success } }", { id });
      if (!d.commentDelete?.success) throw new ServiceError("Linear", `Could not delete comment ${id}.`);
    },
  };
}
