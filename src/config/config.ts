import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import { type Finding, ok } from "./types.ts";

export const ROLES = ["client", "engineer", "lead", "pm", "incident_responder"] as const;
export const LEAD_TOPICS = ["scope", "delivery_date", "version"] as const;

/** The nine actions from the build plan, section 4.2. */
export const ACTIONS = [
  "link_reply_to_task",
  "update_issue",
  "create_issue",
  "assign_owner",
  "ask_client",
  "ask_engineer",
  "reply_to_client",
  "set_follow_up",
  "escalate_to_lead",
] as const;

/** Rule 3: anything the client can read needs approval, so these can never be automated. */
export const CLIENT_VISIBLE_ACTIONS = ["ask_client", "reply_to_client"] as const;

const nullableId = z.string().min(1).nullable().default(null);

const RosterEntry = z.strictObject({
  name: z.string().min(1),
  role: z.enum(ROLES),
  slack: nullableId,
  linear: nullableId,
});

const Engagement = z.strictObject({
  name: z.string().min(1),
  slack_channel_id: z.string().min(1),
  pm_slack_user_id: z.string().min(1),
  linear: z.strictObject({
    team_key: z.string().min(1),
    project_id: z.string().min(1).optional(),
    states: z.strictObject({
      pending_verification: z.string().min(1),
      needs_lead: z.string().min(1),
    }),
  }),
  notion: z.strictObject({ page_ids: z.array(z.string().min(1)).min(1) }),
  roster: z.array(RosterEntry).min(1),
  lead_confirmation_required: z.array(z.enum(LEAD_TOPICS)).default([]),
});

const ConfigSchema = z.strictObject({
  engagements: z.array(Engagement).min(1),
  automation: z.array(z.enum(ACTIONS)).default([]),
  follow_up_reminder_hour: z.number().int().min(0).max(23).default(9),
});

export type Config = z.infer<typeof ConfigSchema>;
export type EngagementConfig = Config["engagements"][number];

const AREA = "Config";
const CHANNEL_ID = /^[CG][A-Z0-9]{8,}$/;
const USER_ID = /^[UW][A-Z0-9]{8,}$/;
const NOTION_ID = /^[0-9a-f]{32}$/i;

/** Values copied from config.example.yaml that were never replaced. */
function isPlaceholder(v: string): boolean {
  return v === "..." || /^[A-Z]0123456789$/.test(v) || /^[A-Z]0(AAA|BBB|CCC|DDD)$/.test(v);
}

const bad = (item: string, message: string, fix?: string): Finding => ({
  area: AREA,
  item,
  status: "invalid",
  message,
  fix,
});

/** Checks the id is not a placeholder and has the right shape. Returns a finding when it does not. */
function checkId(item: string, value: string, pattern: RegExp, kind: string): Finding | null {
  if (isPlaceholder(value)) return bad(item, `"${value}" is still the example value.`, `Replace it with a real ${kind}.`);
  if (!pattern.test(value)) return bad(item, `"${value}" is not a valid ${kind}.`, `Copy the ${kind} from the app (not the name).`);
  return null;
}

/** Rules that need more than one field. Pure: no files, no network. */
export function crossCheck(config: Config): Finding[] {
  const out: Finding[] = [];
  const channels = new Set<string>();

  for (const [i, e] of config.engagements.entries()) {
    const at = (field: string) => `engagements[${i}].${field}`;
    const push = (f: Finding | null) => f && out.push(f);

    push(checkId(at("slack_channel_id"), e.slack_channel_id, CHANNEL_ID, "Slack channel ID (starts with C or G)"));
    push(checkId(at("pm_slack_user_id"), e.pm_slack_user_id, USER_ID, "Slack user ID (starts with U or W)"));
    if (channels.has(e.slack_channel_id)) {
      out.push(bad(at("slack_channel_id"), `Channel ${e.slack_channel_id} is used by more than one engagement.`, "Give each engagement its own channel."));
    }
    channels.add(e.slack_channel_id);

    if (e.linear.project_id && isPlaceholder(e.linear.project_id)) {
      out.push(bad(at("linear.project_id"), "Still the example value.", "Use a real Linear project ID, or delete the line to cover the whole team."));
    }
    for (const [j, id] of e.notion.page_ids.entries()) {
      if (isPlaceholder(id)) {
        out.push(bad(at(`notion.page_ids[${j}]`), "Still the example value.", "Use the page ID from the Notion page URL."));
      } else if (!NOTION_ID.test(id.replace(/-/g, ""))) {
        out.push(bad(at(`notion.page_ids[${j}]`), `"${id}" is not a Notion page ID.`, "Use the 32-character ID at the end of the page URL."));
      }
    }

    const seen = new Set<string>();
    const clash = e.roster.find((p) => p.slack === e.pm_slack_user_id && p.role === "client");
    if (clash) {
      out.push(bad(at("pm_slack_user_id"), `The PM's Slack ID is the same as client ${clash.name}, so client-visible approvals could be approved by the client.`, "Use the PM's own Slack ID."));
    }
    if (e.lead_confirmation_required.length === 0) {
      out.push({
        area: AREA,
        item: at("lead_confirmation_required"),
        status: "warning",
        message: "Empty: scope, delivery-date and version changes will not be marked \"needs lead confirmation\".",
        fix: "List the topics that need a lead, for example [scope, delivery_date, version].",
      });
    }
    for (const [j, p] of e.roster.entries()) {
      if (p.slack) {
        push(checkId(at(`roster[${j}].slack`), p.slack, USER_ID, `Slack user ID for ${p.name}`));
        if (seen.has(p.slack)) out.push(bad(at(`roster[${j}].slack`), `${p.name} repeats Slack ID ${p.slack}.`));
        seen.add(p.slack);
      }
      if (p.linear && isPlaceholder(p.linear)) {
        out.push(bad(at(`roster[${j}].linear`), `Linear ID for ${p.name} is still the example value.`, "Use the person's Linear user ID, or null."));
      }
      if ((p.role === "engineer" || p.role === "lead") && !p.linear) {
        out.push({
          area: AREA,
          item: at(`roster[${j}].linear`),
          status: "warning",
          message: `${p.name} (${p.role}) has no Linear ID, so issues cannot be assigned to them.`,
        });
      }
    }
    for (const role of ["client", "engineer", "lead", "incident_responder"] as const) {
      if (!e.roster.some((p) => p.role === role)) {
        out.push(bad(at("roster"), `The roster has no ${role}.`, `Add at least one person with role: ${role}.`));
      }
    }
    for (const role of ["incident_responder", "engineer", "lead"] as const) {
      for (const [j, p] of e.roster.entries()) {
        if (p.role === role && !p.slack) {
          out.push(bad(at(`roster[${j}].slack`), `${p.name} (${role}) needs a Slack ID so they can be reached.`));
        }
      }
    }
  }

  for (const action of config.automation) {
    if ((CLIENT_VISIBLE_ACTIONS as readonly string[]).includes(action)) {
      out.push(bad("automation", `"${action}" sends text the client can read, so it cannot run without approval.`, "Remove it from automation."));
    }
  }
  return out;
}

export interface LoadedConfig {
  findings: Finding[];
  config: Config | null;
}

/** Parses YAML text. Split from loadConfig so tests need no files. */
export function parseConfig(text: string, path = "config.yaml"): LoadedConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const detail = e instanceof YAMLParseError ? `line ${e.linePos?.[0].line}: ${e.message.split("\n")[0]}` : String(e);
    return { config: null, findings: [bad(path, `Not valid YAML (${detail}).`)] };
  }

  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const findings = parsed.error.issues.map((issue) =>
      bad(issue.path.map(String).join(".") || path, issue.message, "Compare with config.example.yaml."),
    );
    return { config: null, findings };
  }

  const findings = crossCheck(parsed.data);
  const failed = findings.some((f) => f.status === "invalid");
  if (!failed) findings.unshift(ok(AREA, path, `${parsed.data.engagements.length} engagement(s) valid`));
  return { config: failed ? null : parsed.data, findings };
}

export function loadConfig(path: string): LoadedConfig {
  if (!existsSync(path)) {
    return {
      config: null,
      findings: [
        {
          area: AREA,
          item: path,
          status: "missing",
          message: "Config file not found.",
          fix: `Copy config.example.yaml to ${path} and replace every placeholder.`,
        },
      ],
    };
  }
  return parseConfig(readFileSync(path, "utf8"), path);
}
