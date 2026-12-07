import { z } from "zod";
import type { EngagementConfig } from "../config/config.ts";
import { ServiceError } from "../seed/http.ts";
import { linearRef, notionRef, SourceLedger, slackRef } from "./ledger.ts";
import { proposalJsonSchema } from "./proposal.ts";
import type { Readers, ThreadMessage } from "./readers.ts";
import { quoteUntrusted, slackTime } from "./untrusted.ts";

/**
 * The read tools the model may call (build plan 4.1). Each one only reaches the Slack channel, Linear
 * team / project and Notion pages configured for the engagement, and records what it returned in the
 * ledger so the policy can check citations (rule 2). None of them writes anything (rule 1).
 */

export interface ToolContext {
  engagement: EngagementConfig;
  readers: Readers;
  ledger: SourceLedger;
  /** The client message being handled. */
  message: { ts: string; text: string; userId: string | null; permalink?: string };
  /** Per-message cache of the Notion pages in scope and their text. */
  notionCache?: Map<string, { title: string; text: string }>;
}

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(args: z.infer<S>, ctx: ToolContext): Promise<unknown>;
}

const tool = <S extends z.ZodType>(t: ToolDef<S>) => t;

/** A problem the model can fix by calling differently. Returned to it as the tool result. */
export class ToolError extends Error {}

const MAX_NOTION_PAGES = 50;
const MAX_NOTION_DEPTH = 3;

function personFor(ctx: ToolContext, m: ThreadMessage) {
  const p = m.userId ? ctx.engagement.roster.find((r) => r.slack === m.userId) : undefined;
  if (p) return { author: p.name, role: p.role };
  return { author: m.username ?? m.userId ?? "unknown", role: m.isBot ? "bot" : "not on roster" };
}

function slackOut(ctx: ToolContext, m: ThreadMessage) {
  const who = personFor(ctx, m);
  const ref = slackRef(m.ts);
  ctx.ledger.add({ ref, kind: "slack", text: m.text, url: m.ts === ctx.message.ts ? ctx.message.permalink : undefined });
  return {
    ref,
    ...who,
    time: slackTime(m.ts),
    in_thread_of: m.threadTs ? slackRef(m.threadTs) : null,
    replies: m.replyCount,
    text: quoteUntrusted(m.text, { source: ref, author: who.author, role: who.role, time: slackTime(m.ts) }),
  };
}

const scope = (ctx: ToolContext) => ({ teamKey: ctx.engagement.linear.team_key, projectId: ctx.engagement.linear.project_id });

/** All Notion pages the engagement may read: the configured pages and their child pages. */
async function notionPages(ctx: ToolContext): Promise<Map<string, { title: string; text: string }>> {
  if (ctx.notionCache) return ctx.notionCache;
  const pages = new Map<string, { title: string; text: string }>();
  const queue = ctx.engagement.notion.page_ids.map((id) => ({ id: notionRef(id).slice(7), depth: 0 }));
  while (queue.length && pages.size < MAX_NOTION_PAGES) {
    const { id, depth } = queue.shift()!;
    if (pages.has(id)) continue;
    const [title, blocks] = await Promise.all([ctx.readers.notion.pageTitle(id), ctx.readers.notion.blocks(id)]);
    const text = blocks.map((b) => (b.type === "todo" ? `[${b.checked ? "x" : " "}] ${b.text}` : b.type === "h2" ? `## ${b.text}` : b.type === "bullet" ? `- ${b.text}` : b.text)).join("\n");
    pages.set(id, { title, text });
    if (depth < MAX_NOTION_DEPTH) {
      for (const c of await ctx.readers.notion.childPages(id)) queue.push({ id: notionRef(c.id).slice(7), depth: depth + 1 });
    }
  }
  ctx.notionCache = pages;
  return pages;
}

const terms = (q: string) => q.toLowerCase().split(/[^\p{L}\p{N}.-]+/u).filter((t) => t.length > 1);
const score = (text: string, ts: string[]) => {
  const low = text.toLowerCase();
  return ts.reduce((n, t) => n + (low.includes(t) ? 1 : 0), 0);
};

export const READ_TOOLS = [
  tool({
    name: "get_thread",
    description:
      "The Slack thread a message belongs to, with each author's role from the roster. Optionally also the most recent top-level messages before it in the channel, to see whether a question was already answered. Defaults to the message being handled.",
    schema: z.strictObject({
      ts: z.string().regex(/^\d+\.\d+$/).optional().describe("Slack ts of a message in this channel. Default: the message being handled."),
      recent: z.number().int().min(0).max(30).default(0).describe("How many earlier top-level channel messages to include."),
    }),
    async run(args, ctx) {
      const channel = ctx.engagement.slack_channel_id;
      const ts = args.ts ?? ctx.message.ts;
      const thread = await ctx.readers.slack.thread(channel, ts);
      if (thread.length === 0) throw new ToolError(`No message ${ts} in this engagement's channel.`);
      const root = thread[0]!;
      const recent = args.recent > 0 ? await ctx.readers.slack.recent(channel, root.ts, args.recent) : [];
      return { thread: thread.map((m) => slackOut(ctx, m)), recent_channel_messages: recent.map((m) => slackOut(ctx, m)) };
    },
  }),

  tool({
    name: "search_linear",
    description: "Find issues in this engagement's Linear team / project by words, label or state. Returns up to 10, best match first.",
    schema: z
      .strictObject({
        text: z.string().trim().min(1).max(200).optional(),
        label: z.string().trim().min(1).optional(),
        state: z.string().trim().min(1).optional(),
      })
      .refine((a) => a.text || a.label || a.state, "give at least one of text, label, state"),
    async run(args, ctx) {
      const all = await ctx.readers.linear.issuesInScope(scope(ctx));
      const ts = args.text ? terms(args.text) : [];
      const hits = all
        .filter((i) => !args.label || i.labels.some((l) => l.toLowerCase() === args.label!.toLowerCase()))
        .filter((i) => !args.state || i.state.toLowerCase() === args.state.toLowerCase())
        .map((i) => ({ i, s: ts.length ? score(`${i.identifier} ${i.title} ${i.description}`, ts) : 1 }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 10);
      return {
        issues: hits.map(({ i }) => {
          const ref = linearRef(i.identifier);
          ctx.ledger.add({ ref, kind: "linear", text: `${i.title}\n${i.description}`, url: i.url ?? undefined });
          return { ref, identifier: i.identifier, title: i.title, state: i.state, due: i.dueDate, assignee: i.assignee, labels: i.labels };
        }),
      };
    },
  }),

  tool({
    name: "get_linear_issue",
    description: "Detail of one Linear issue in this engagement: state, owner, due date, labels, description, comments, relations, milestone.",
    schema: z.strictObject({ identifier: z.string().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/).transform((s) => s.toUpperCase()) }),
    async run(args, ctx) {
      const s = scope(ctx);
      const i = await ctx.readers.linear.issue(args.identifier);
      // Same answer for "does not exist" and "outside the engagement", so the tool reveals nothing beyond scope.
      if (!i || i.teamKey !== s.teamKey || (s.projectId && i.projectId !== s.projectId)) {
        throw new ToolError(`${args.identifier} is not an issue in this engagement.`);
      }
      const ref = linearRef(i.identifier);
      const comments = i.comments.map((c) => `${c.author ?? "unknown"} (${c.createdAt}): ${c.body}`);
      ctx.ledger.add({ ref, kind: "linear", text: [i.title, i.description, ...comments].join("\n"), url: i.url ?? undefined });
      return {
        ref,
        identifier: i.identifier,
        title: i.title,
        state: i.state,
        due: i.dueDate,
        assignee: i.assignee,
        labels: i.labels,
        milestone: i.milestone,
        relations: i.relations,
        description: quoteUntrusted(i.description, { source: ref }),
        comments: i.comments.map((c) => ({ author: c.author, time: c.createdAt, text: quoteUntrusted(c.body, { source: ref, author: c.author ?? undefined }) })),
      };
    },
  }),

  tool({
    name: "search_notion",
    description: "Search this engagement's approved Notion pages (and their child pages) by words. Returns up to 5 pages with a snippet.",
    schema: z.strictObject({ text: z.string().trim().min(1).max(200) }),
    async run(args, ctx) {
      const ts = terms(args.text);
      const pages = [...(await notionPages(ctx)).entries()]
        .map(([id, p]) => ({ id, p, s: score(`${p.title}\n${p.text}`, ts) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 5);
      return {
        pages: pages.map(({ id, p }) => {
          const ref = notionRef(id);
          ctx.ledger.add({ ref, kind: "notion", text: `${p.title}\n${p.text}` });
          // The line matching the most search words, so the snippet shows why the page matched.
          const best = p.text.split("\n").reduce<{ l: string; s: number }>((b, l) => (score(l, ts) > b.s ? { l, s: score(l, ts) } : b), { l: "", s: 0 });
          const line = best.s > 0 ? best.l : p.text.slice(0, 200);
          return { ref, title: p.title, snippet: quoteUntrusted(line.slice(0, 300), { source: ref }) };
        }),
      };
    },
  }),

  tool({
    name: "get_notion_page",
    description: "Full text of one approved Notion page. Only pages listed for this engagement, and their child pages, can be read.",
    schema: z.strictObject({ page_id: z.string().trim().min(32).max(40) }),
    async run(args, ctx) {
      const id = notionRef(args.page_id.replace(/^notion:/, "")).slice(7);
      const p = (await notionPages(ctx)).get(id);
      if (!p) throw new ToolError("That page is not one of this engagement's approved Notion pages.");
      const ref = notionRef(id);
      ctx.ledger.add({ ref, kind: "notion", text: `${p.title}\n${p.text}` });
      return { ref, title: p.title, text: quoteUntrusted(p.text, { source: ref }) };
    },
  }),

  tool({
    name: "get_roster",
    description: "People on this engagement with their role (client, engineer, lead, pm, incident_responder) and whether they have Slack and Linear accounts.",
    schema: z.strictObject({}),
    async run(_args, ctx) {
      return {
        people: ctx.engagement.roster.map((p) => ({ name: p.name, role: p.role, has_slack: Boolean(p.slack), has_linear: Boolean(p.linear) })),
      };
    },
  }),
] as const;

export type ReadToolName = (typeof READ_TOOLS)[number]["name"];
export const PROPOSE_TOOL = "propose_actions";

/**
 * invalid: the model called it wrongly (unknown tool, bad arguments); counts toward the retry limit.
 * failed: a well-formed call the tool refused or a service could not answer (out of scope, not found).
 */
export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string; kind: "invalid" | "failed" };

/**
 * Runs one tool call from the model. Bad arguments, unknown tools and out-of-scope reads come back as
 * errors for the model to fix (phase 4 retries at most twice). Service failures come back as errors too.
 */
export async function runTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const t = READ_TOOLS.find((x) => x.name === name);
  if (!t) return { ok: false, error: `Unknown tool "${name}". Read tools: ${READ_TOOLS.map((x) => x.name).join(", ")}; finish with ${PROPOSE_TOOL}.`, kind: "invalid" };
  const parsed = t.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return { ok: false, error: `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, kind: "invalid" };
  }
  try {
    return { ok: true, result: await (t.run as (a: unknown, c: ToolContext) => Promise<unknown>)(parsed.data, ctx) };
  } catch (e) {
    if (e instanceof ToolError || e instanceof ServiceError) return { ok: false, error: e.message, kind: "failed" };
    throw e;
  }
}

/** Starts the ledger for one message: the message itself is always a source the agent has seen. */
export function startLedger(message: { ts: string; text: string; permalink?: string }): SourceLedger {
  const l = new SourceLedger();
  l.add({ ref: slackRef(message.ts), kind: "slack", text: message.text, url: message.permalink });
  return l;
}

/** Tool definitions in the OpenAI function-calling format, for the model (phase 4). */
export function toolDefinitions() {
  const fn = (name: string, description: string, parameters: Record<string, unknown>) => ({ type: "function" as const, function: { name, description, parameters } });
  return [
    ...READ_TOOLS.map((t) => fn(t.name, t.description, z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>)),
    fn(
      PROPOSE_TOOL,
      "Your final answer for this message. Call it exactly once. Cite every fact and action with refs the tools returned.",
      proposalJsonSchema(),
    ),
  ];
}
