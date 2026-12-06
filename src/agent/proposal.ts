import { z } from "zod";

/**
 * The `propose_actions` result: the model's only output (build plan, section 4.2).
 *
 * Sources are flat strings the read tools hand out, so the model can copy them exactly:
 *   slack:<message ts>      linear:<issue identifier, e.g. TIC-32>      notion:<32-character page id>
 * The schema only checks the shape. Whether a source was really seen this run is the policy's job (rule 2).
 */

export const SOURCE_REF = /^(slack:\d+\.\d+|linear:[A-Z][A-Z0-9]*-\d+|notion:[0-9a-f]{32})$/;

export const SourceRef = z.string().regex(SOURCE_REF, "a source looks like slack:<ts>, linear:<ISSUE-1> or notion:<page id>");
const Sources = z.array(SourceRef).describe("Where this comes from. Copy refs exactly as the tools returned them.");
const IssueId = z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, "a Linear identifier such as TIC-32");
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");
const Text = z.string().trim().min(1).max(4000);

export const CLASSIFICATIONS = ["request", "question", "blocker", "priority_change", "resolved", "possible_incident"] as const;

const base = { sources: Sources, reason: z.string().trim().max(500).optional() };

export const ActionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("link_reply_to_task"), issue: IssueId, comment: Text, ...base }),
  z.strictObject({
    type: z.literal("update_issue"),
    issue: IssueId,
    changes: z
      .strictObject({
        state: z.string().trim().min(1).optional(),
        due_date: Day.optional(),
        description: Text.optional(),
        version: z.string().trim().min(1).optional(),
      })
      .refine((c) => Object.keys(c).length > 0, "name at least one change"),
    ...base,
  }),
  z.strictObject({ type: z.literal("create_issue"), title: z.string().trim().min(1).max(200), description: Text, ...base }),
  z.strictObject({ type: z.literal("assign_owner"), issue: IssueId, person: z.string().trim().min(1), ...base }),
  z.strictObject({ type: z.literal("ask_client"), text: Text, ...base }),
  z.strictObject({ type: z.literal("ask_engineer"), person: z.string().trim().min(1), text: Text, ...base }),
  z.strictObject({ type: z.literal("reply_to_client"), text: Text, ...base }),
  z.strictObject({ type: z.literal("set_follow_up"), date: Day, what: Text, issue: IssueId.optional(), ...base }),
  z.strictObject({ type: z.literal("escalate_to_lead"), impact: Text, decision_needed: Text, ...base }),
]);

export const ProposalSchema = z.strictObject({
  classification: z.enum(CLASSIFICATIONS),
  summary: z.string().trim().min(1).max(600),
  confirmed: z.array(z.strictObject({ fact: z.string().trim().min(1).max(600), sources: Sources })).default([]),
  open_questions: z
    .array(z.strictObject({ question: z.string().trim().min(1).max(600), who: z.string().trim().min(1).optional() }))
    .default([]),
  candidate_tasks: z.array(z.strictObject({ issue: IssueId, reason: z.string().trim().min(1).max(500) })).default([]),
  actions: z.array(ActionSchema).max(10).default([]),
});

export type Proposal = z.infer<typeof ProposalSchema>;
export type Action = z.infer<typeof ActionSchema>;
export type ActionType = Action["type"];
export type Classification = (typeof CLASSIFICATIONS)[number];

/** The issue an action points at, if any. */
export function actionIssue(a: Action): string | null {
  return "issue" in a && typeof a.issue === "string" ? a.issue : null;
}

/** Text a person will read for this action (client, engineer or lead), shown in full on the card. */
export function actionText(a: Action): string | null {
  switch (a.type) {
    case "ask_client":
    case "reply_to_client":
    case "ask_engineer":
      return a.text;
    case "link_reply_to_task":
      return a.comment;
    case "escalate_to_lead":
      return `Impact: ${a.impact}\nDecision needed: ${a.decision_needed}`;
    default:
      return null;
  }
}

export type ParseResult = { ok: true; proposal: Proposal } | { ok: false; error: string };

/** Validates raw model output. The error text is written to be returned to the model for a retry. */
export function parseProposal(raw: unknown): ParseResult {
  const r = ProposalSchema.safeParse(raw);
  if (r.success) return { ok: true, proposal: r.data };
  const lines = r.error.issues.slice(0, 8).map((i) => `- ${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
  return { ok: false, error: `propose_actions arguments are invalid:\n${lines.join("\n")}` };
}

/** JSON Schema for the tool definition sent to the model (OpenAI function-calling format, phase 4). */
export function proposalJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(ProposalSchema, { io: "input" }) as Record<string, unknown>;
}
