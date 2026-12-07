import type { EngagementConfig } from "../config/config.ts";
import type { Action } from "../agent/proposal.ts";
import type { LinearWriter } from "./linear.ts";

/**
 * Applies one action that the policy allowed and, unless it is automatic, the PM approved (build plan 4.2).
 * This is the only place that writes to Linear or posts as the assistant outside the PM's DMs.
 *
 * It checks scope again at write time: an issue must belong to the engagement's Linear team (and project,
 * when one is configured), and people must be on the roster with the right role. The policy already checked
 * these against what the tools returned; checking again here means a bug upstream cannot write elsewhere.
 */

export interface SlackWriter {
  post(a: { channel: string; text: string; threadTs?: string }): Promise<{ channel: string; ts: string }>;
}

export interface ExecContext {
  engagement: EngagementConfig;
  /** The client message the card is about. Replies go into its thread. */
  message: { channel: string; ts: string; threadTs: string | null; permalink: string | null };
  linear: LinearWriter;
  slack: SlackWriter;
  addFollowUp(f: { dueDate: string; what: string; issue: string | null }): number;
}

export type ExecResult = { ok: true; detail: string } | { ok: false; error: string };

/** Broadcast mentions in text the assistant posts are flattened, whoever wrote the text. */
export const flattenBroadcasts = (t: string) => t.replace(/<!(channel|here|everyone)(\|[^>]*)?>/g, "@$1");

const sourceLine = (ctx: ExecContext) =>
  ctx.message.permalink ? `<${ctx.message.permalink}|the client's message>` : `message ${ctx.message.ts} in the client channel`;

async function issueInScope(ctx: ExecContext, identifier: string) {
  const issue = await ctx.linear.issue(identifier);
  if (!issue) throw new ExecError(`${identifier} does not exist in Linear.`);
  const l = ctx.engagement.linear;
  if (issue.teamKey !== l.team_key) throw new ExecError(`${identifier} belongs to team ${issue.teamKey}, not ${l.team_key}.`);
  if (l.project_id && issue.projectId !== l.project_id) throw new ExecError(`${identifier} is not in the engagement's Linear project.`);
  return issue;
}

class ExecError extends Error {}

const person = (ctx: ExecContext, name: string) => ctx.engagement.roster.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());

export async function execute(a: Action, ctx: ExecContext): Promise<ExecResult> {
  try {
    return { ok: true, detail: await run(a, ctx) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function run(a: Action, ctx: ExecContext): Promise<string> {
  const threadTs = ctx.message.threadTs ?? ctx.message.ts;

  switch (a.type) {
    case "link_reply_to_task": {
      const issue = await issueInScope(ctx, a.issue);
      const link = ctx.message.permalink ? `\n\nClient message: ${ctx.message.permalink}` : "";
      await ctx.linear.comment(issue.id, `${a.comment}${link}`);
      return `Comment added to ${a.issue}.`;
    }

    case "update_issue": {
      const issue = await issueInScope(ctx, a.issue);
      const input: { stateId?: string; dueDate?: string; description?: string } = {};
      if (a.changes.state) {
        const id = await ctx.linear.stateId(issue.teamId, a.changes.state);
        if (!id) throw new ExecError(`Team ${issue.teamKey} has no state named "${a.changes.state}".`);
        input.stateId = id;
      }
      if (a.changes.due_date) input.dueDate = a.changes.due_date;
      if (a.changes.description) input.description = a.changes.description;
      const done: string[] = [];
      if (Object.keys(input).length) {
        await ctx.linear.update(issue.id, input);
        done.push(...Object.keys(input).map((k) => (k === "stateId" ? `state "${a.changes.state}"` : k === "dueDate" ? `due date ${a.changes.due_date}` : "description")));
      }
      // Linear has no version field, so a version change is recorded as a comment on the issue.
      if (a.changes.version) {
        await ctx.linear.comment(issue.id, `Version in scope changed to ${a.changes.version}, approved by the PM in Slack.`);
        done.push(`version ${a.changes.version} (as a comment)`);
      }
      return `${a.issue} updated: ${done.join(", ")}.`;
    }

    case "create_issue": {
      const teamId = await ctx.linear.teamId(ctx.engagement.linear.team_key);
      if (!teamId) throw new ExecError(`Linear team ${ctx.engagement.linear.team_key} not found.`);
      const link = ctx.message.permalink ? `\n\nFrom the client's message: ${ctx.message.permalink}` : "";
      const made = await ctx.linear.create({
        teamId,
        ...(ctx.engagement.linear.project_id ? { projectId: ctx.engagement.linear.project_id } : {}),
        title: a.title,
        description: `${a.description}${link}`,
      });
      return `Created ${made.identifier}${made.url ? ` (${made.url})` : ""}.`;
    }

    case "assign_owner": {
      const p = person(ctx, a.person);
      if (!p) throw new ExecError(`${a.person} is not on the roster.`);
      if (!p.linear) throw new ExecError(`${p.name} has no Linear user id in the config.`);
      const issue = await issueInScope(ctx, a.issue);
      await ctx.linear.update(issue.id, { assigneeId: p.linear });
      return `${a.issue} assigned to ${p.name}.`;
    }

    case "ask_client":
    case "reply_to_client": {
      await ctx.slack.post({ channel: ctx.message.channel, threadTs, text: flattenBroadcasts(a.text) });
      return "Posted in the client thread.";
    }

    case "ask_engineer": {
      const p = person(ctx, a.person);
      if (!p || (p.role !== "engineer" && p.role !== "lead")) throw new ExecError(`${a.person} is not an engineer or lead on the roster.`);
      if (!p.slack) throw new ExecError(`${p.name} has no Slack id in the config.`);
      await ctx.slack.post({ channel: p.slack, text: `${flattenBroadcasts(a.text)}\n\n_About ${sourceLine(ctx)}. Sent by the Client Request Assistant after the PM approved it._` });
      return `Sent to ${p.name} as a DM.`;
    }

    case "escalate_to_lead": {
      const leads = ctx.engagement.roster.filter((p) => p.role === "lead" && p.slack);
      if (!leads.length) throw new ExecError("No lead with a Slack id on the roster.");
      const text = [
        `*Decision needed* (${ctx.engagement.name})`,
        `*Impact:* ${flattenBroadcasts(a.impact)}`,
        `*Decision needed:* ${flattenBroadcasts(a.decision_needed)}`,
        `_About ${sourceLine(ctx)}. Sent by the Client Request Assistant after the PM approved it._`,
      ].join("\n");
      for (const l of leads) await ctx.slack.post({ channel: l.slack!, text });
      return `Sent to ${leads.map((l) => l.name).join(", ")} as a DM.`;
    }

    case "set_follow_up": {
      const id = ctx.addFollowUp({ dueDate: a.date, what: a.what, issue: a.issue ?? null });
      return `Follow-up ${id} set for ${a.date}.`;
    }
  }
}

/** Rule 7: the only thing a possible incident causes is this alert to the designated responders. */
export async function alertResponders(
  slack: SlackWriter,
  incident: { responderSlackIds: string[]; text: string },
): Promise<{ sent: string[]; failed: { to: string; error: string }[] }> {
  const sent: string[] = [];
  const failed: { to: string; error: string }[] = [];
  for (const to of incident.responderSlackIds) {
    try {
      await slack.post({ channel: to, text: `:rotating_light: ${incident.text}` });
      sent.push(to);
    } catch (e) {
      failed.push({ to, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { sent, failed };
}
