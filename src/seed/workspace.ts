import { stringify } from "yaml";
import { SYNTHETIC_NOTE } from "../../fixtures/kestrel-lend.ts";
import type { Block, Fixture, IssueFixture, LinearIssue, LinearState, Persona, Ports, SlackFixture, SlackMessage } from "./types.ts";

/** Thrown before anything is written when the target does not look like a throwaway workspace. */
export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyError";
  }
}

export interface DemoInputs {
  /** An empty Notion page you made, shared with the integration. The seed creates pages under it. */
  notionRootPageId: string;
  /** Your own Slack member ID. You receive the private cards later. */
  pmSlackUserId: string;
  /** Use an existing Linear team instead of creating the fixture's (for example when the workspace already has one). */
  linearTeamKey?: string;
}

/** Everything the later steps need to know about the workspaces. */
export interface Resolved {
  slackChannelId: string;
  notionRootId: string;
  pmSlackUserId: string;
  teamId: string;
  teamKey: string;
  projectId: string;
  states: LinearState[];
  labelIds: Map<string, string>;
  /** Persona key -> workspace member ID, or null when nobody in that workspace has the persona's name. */
  slackIds: Record<string, string | null>;
  linearUserIds: Record<string, string | null>;
}

type Log = (line: string) => void;

// ------------------------------------------------------------- naming rules

const persona = (fx: Fixture, key: string): Persona => {
  const p = fx.personas.find((x) => x.key === key);
  if (!p) throw new Error(`Fixture refers to unknown persona "${key}".`);
  return p;
};

/** The name a persona's Slack messages are posted under. */
export function authorName(fx: Fixture, as: string): string {
  if (as === "notice") return "Synthetic data notice";
  const p = persona(fx, as);
  return `${p.name} (${p.role.replace("_", " ")}, synthetic)`;
}

const MARKER = /seed:([a-z0-9-]+)\s*$/;

/** The key a seeded issue carries at the end of its description, or null. */
export function markerKey(description: string): string | null {
  return MARKER.exec(description)?.[1] ?? null;
}

export function issueDescription(fx: Fixture, i: IssueFixture): string {
  const owner = i.owner ? persona(fx, i.owner) : null;
  const ownerLine = owner ? `Owner: ${owner.name} (${owner.role.replace("_", " ")})` : "Owner: nobody yet";
  return `${ownerLine}\n\n${i.body}\n\n${SYNTHETIC_NOTE}. seed:${i.key}`;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const STATE_TYPE = { backlog: "backlog", todo: "unstarted", in_progress: "started", done: "completed" } as const;

export function resolveState(states: LinearState[], key: IssueFixture["state"], fx: Fixture): LinearState {
  const custom = fx.linear.customStates.find((c) => c.key === key);
  if (custom) {
    const s = states.find((x) => x.name === custom.name);
    if (!s) throw new Error(`Workflow state "${custom.name}" does not exist.`);
    return s;
  }
  const type = STATE_TYPE[key as keyof typeof STATE_TYPE];
  const customNames = new Set(fx.linear.customStates.map((c) => c.name));
  const s = states.filter((x) => x.type === type && !customNames.has(x.name)).sort((a, b) => a.position - b.position)[0];
  if (!s) throw new Error(`The Linear team has no workflow state of type "${type}" (needed for "${key}").`);
  return s;
}

// ---------------------------------------------------------------- prepare

/**
 * Finds or creates the containers: Slack channel, Linear team, states, labels and project.
 * Never deletes anything. Throws SafetyError before writing if the target is not clearly synthetic.
 */
export async function prepare(ports: Ports, fx: Fixture, inputs: DemoInputs, log: Log): Promise<Resolved> {
  if (!fx.slackChannelName.includes("synthetic") || !fx.linear.projectName.includes("(synthetic)")) {
    throw new SafetyError('The fixture names must contain "synthetic". Refusing to run.');
  }
  const rootTitle = await ports.notion.pageTitle(inputs.notionRootPageId);
  if (!rootTitle.toLowerCase().includes(fx.notionPageTitleMarker)) {
    throw new SafetyError(
      `The Notion root page is titled "${rootTitle}". Its title must contain "${fx.notionPageTitleMarker}" so reset can never touch a real page. Rename it, or make a new empty page for this.`,
    );
  }

  const channel = await ports.slack.ensureChannel(fx.slackChannelName);
  log(`Slack: channel #${channel.name} (${channel.id})`);

  const names = fx.personas.map((p) => p.name);
  const slackFound = await ports.slack.findUsers(names);
  const slackIds: Record<string, string | null> = {};
  for (const p of fx.personas) slackIds[p.key] = slackFound.get(p.name.toLowerCase()) ?? null;

  await ports.slack.invite(channel.id, inputs.pmSlackUserId);
  for (const id of Object.values(slackIds)) if (id) await ports.slack.invite(channel.id, id);

  const team = await ports.linear.ensureTeam(inputs.linearTeamKey ?? fx.linear.teamKey, fx.linear.teamName);
  for (const s of fx.linear.customStates) await ports.linear.ensureState(team.id, s.name, s.type);
  const states = await ports.linear.states(team.id);
  const labelIds = new Map<string, string>();
  for (const name of fx.linear.labels) labelIds.set(name, (await ports.linear.ensureLabel(team.id, name)).id);
  const project = await ports.linear.ensureProject(team.id, fx.linear.projectName, fx.linear.projectDescription);
  log(`Linear: team ${team.key}, project "${project.name}"`);

  const linearFound = await ports.linear.findUsers(names);
  const linearUserIds: Record<string, string | null> = {};
  for (const p of fx.personas) linearUserIds[p.key] = linearFound.get(p.name.toLowerCase()) ?? null;

  return {
    slackChannelId: channel.id,
    notionRootId: inputs.notionRootPageId.replace(/-/g, ""),
    pmSlackUserId: inputs.pmSlackUserId,
    teamId: team.id,
    teamKey: team.key,
    projectId: project.id,
    states,
    labelIds,
    slackIds,
    linearUserIds,
  };
}

// ------------------------------------------------------------------- Slack

/** Extra wait after a message, so the channel fills at a human pace. */
const PACE_MS = { quick: 0, normal: 1500, slow: 4000 } as const;

async function postFixtureMessages(ports: Ports, fx: Fixture, r: Resolved): Promise<void> {
  const tsByKey = new Map<string, string>();
  for (const m of fx.slackMessages) {
    const threadTs = m.thread ? tsByKey.get(m.thread) : undefined;
    if (m.thread && !threadTs) throw new Error(`Slack fixture "${m.key}" replies to "${m.thread}", which is not posted before it.`);
    const icon = m.as === "notice" ? ":information_source:" : persona(fx, m.as).icon;
    const ts = await ports.slack.post(r.slackChannelId, { text: m.editedFrom ?? m.text, author: authorName(fx, m.as), icon, threadTs, waitMs: PACE_MS[m.pace ?? "normal"] });
    tsByKey.set(m.key, ts);
    if (m.editedFrom) await ports.slack.update(r.slackChannelId, ts, m.text);
    for (const name of m.reactions ?? []) await ports.slack.react(r.slackChannelId, ts, name);
  }
}

// ------------------------------------------------------------------ Linear

interface WantedIssue {
  title: string;
  description: string;
  stateId: string;
  stateName: string;
  assigneeId: string | null;
  dueDate: string | null;
  labelIds: string[];
  labels: string[];
}

function wantedIssue(fx: Fixture, r: Resolved, i: IssueFixture): WantedIssue {
  const state = resolveState(r.states, i.state, fx);
  const labelIds = i.labels.map((l) => {
    const id = r.labelIds.get(l);
    if (!id) throw new Error(`Issue "${i.key}" uses label "${l}", which is not in the fixture's label list.`);
    return id;
  });
  return {
    title: i.title,
    description: issueDescription(fx, i),
    stateId: state.id,
    stateName: state.name,
    assigneeId: i.owner ? (r.linearUserIds[i.owner] ?? null) : null,
    dueDate: i.due,
    labelIds,
    labels: [...i.labels].sort(),
  };
}

const sameLabels = (a: string[], b: string[]) => [...a].sort().join("|") === [...b].sort().join("|");

async function createIssue(ports: Ports, r: Resolved, w: WantedIssue): Promise<string> {
  const made = await ports.linear.createIssue({
    teamId: r.teamId,
    projectId: r.projectId,
    title: w.title,
    description: w.description,
    stateId: w.stateId,
    assigneeId: w.assigneeId,
    dueDate: w.dueDate,
    labelIds: w.labelIds,
  });
  return made.identifier;
}

// -------------------------------------------------------------------- seed

/** Creates what is missing. Leaves anything that already exists alone, even if it has drifted. */
export async function seed(ports: Ports, fx: Fixture, r: Resolved, log: Log): Promise<void> {
  const existing = await ports.slack.messages(r.slackChannelId);
  if (existing.length === 0) {
    await postFixtureMessages(ports, fx, r);
    log(`Slack: posted ${fx.slackMessages.length} messages`);
  } else {
    log(`Slack: channel already has ${existing.length} message(s); left as is. Run reset-demo to restore it.`);
  }

  const have = new Set((await ports.linear.issues(r.projectId)).map((i) => markerKey(i.description)));
  for (const i of fx.issues) {
    if (have.has(i.key)) continue;
    const id = await createIssue(ports, r, wantedIssue(fx, r, i));
    log(`Linear: created ${id} "${i.title}"`);
  }

  const titles = new Set((await ports.notion.childPages(r.notionRootId)).map((p) => p.title));
  for (const p of fx.pages) {
    if (titles.has(p.title)) continue;
    await ports.notion.createPage(r.notionRootId, p.title, p.blocks);
    log(`Notion: created page "${p.title}"`);
  }
}

// ------------------------------------------------------------------- reset

const sameBlocks = (a: Block[], b: Block[]) =>
  a.length === b.length && a.every((x, i) => x.type === b[i]!.type && x.text === b[i]!.text && Boolean(x.checked) === Boolean(b[i]!.checked));

/** Brings every workspace back to the fixture, removing what scenario runs added. */
export async function reset(ports: Ports, fx: Fixture, r: Resolved, log: Log): Promise<void> {
  // Slack: only messages this app posted can be deleted. A person's own messages stay.
  const msgs = await ports.slack.messages(r.slackChannelId);
  const mine = msgs.filter((m) => m.isBot);
  if (slackLines(fx, msgs, "got").filter((l) => !l.startsWith("slack unremovable")).join("\n") === slackLines(fx, [], "want").join("\n")) {
    log("Slack: already at the start state");
  } else {
    for (const m of [...mine].reverse()) await ports.slack.remove(r.slackChannelId, m.ts, m.userId);
    await postFixtureMessages(ports, fx, r);
    log(`Slack: removed ${mine.length} message(s) and posted ${fx.slackMessages.length}`);
  }
  const foreign = msgs.filter((m) => !m.isBot).length;
  if (foreign > 0) log(`Slack: ${foreign} message(s) were written by people, not this app. Delete them by hand.`);

  // Linear: match issues to the fixture by the key at the end of the description.
  const issues = await ports.linear.issues(r.projectId);
  const known = new Set(fx.issues.map((i) => i.key));
  const byKey = new Map<string, LinearIssue>();
  const extras: LinearIssue[] = [];
  for (const i of issues) {
    const key = markerKey(i.description);
    if (key && known.has(key) && !byKey.has(key)) byKey.set(key, i);
    else extras.push(i);
  }
  for (const f of fx.issues) {
    const w = wantedIssue(fx, r, f);
    const have = byKey.get(f.key);
    if (!have) {
      log(`Linear: created ${await createIssue(ports, r, w)} "${f.title}"`);
      continue;
    }
    const patch: Parameters<Ports["linear"]["updateIssue"]>[1] = {};
    if (have.title !== w.title) patch.title = w.title;
    if (norm(have.description) !== norm(w.description)) patch.description = w.description;
    if (have.state !== w.stateName) patch.stateId = w.stateId;
    if (have.assigneeId !== w.assigneeId) patch.assigneeId = w.assigneeId;
    if (have.dueDate !== w.dueDate) patch.dueDate = w.dueDate;
    if (!sameLabels(have.labels, w.labels)) patch.labelIds = w.labelIds;
    if (Object.keys(patch).length > 0) {
      await ports.linear.updateIssue(have.id, patch);
      log(`Linear: restored ${have.identifier} (${Object.keys(patch).join(", ")})`);
    }
    for (const c of have.comments) await ports.linear.deleteComment(c.id);
    if (have.comments.length > 0) log(`Linear: removed ${have.comments.length} comment(s) from ${have.identifier}`);
  }
  for (const e of extras) {
    await ports.linear.archiveIssue(e.id);
    log(`Linear: archived extra issue ${e.identifier} "${e.title}"`);
  }

  // Notion: restore each fixture page. Other pages under the root are left alone.
  const children = await ports.notion.childPages(r.notionRootId);
  for (const p of fx.pages) {
    const page = children.find((c) => c.title === p.title);
    if (!page) {
      await ports.notion.createPage(r.notionRootId, p.title, p.blocks);
      log(`Notion: created page "${p.title}"`);
    } else if (!sameBlocks(await ports.notion.blocks(page.id), p.blocks)) {
      await ports.notion.replaceBlocks(page.id, p.blocks);
      log(`Notion: restored page "${p.title}"`);
    }
  }
}

// ---------------------------------------------------------------- snapshot

/** One line per fact, so a diff reads as plain sentences. Slack lines carry their position. */
const reactionSuffix = (names: string[]) => (names.length > 0 ? ` [reactions: ${[...names].sort().join(", ")}]` : "");

function slackLines(fx: Fixture, msgs: SlackMessage[], side: "want" | "got"): string[] {
  const lines: string[] = [];
  if (side === "want") {
    const index = new Map<string, number>(fx.slackMessages.map((m: SlackFixture, i) => [m.key, i]));
    fx.slackMessages.forEach((m, i) => {
      const reply = m.thread ? ` (reply to ${index.get(m.thread)})` : "";
      lines.push(`slack ${i}${reply}: ${authorName(fx, m.as)}: ${m.text}${reactionSuffix(m.reactions ?? [])}`);
    });
    return lines;
  }
  const mine = msgs.filter((m) => m.isBot);
  mine.forEach((m, i) => {
    const parent = m.threadTs ? mine.findIndex((x) => x.ts === m.threadTs) : -1;
    const reply = m.threadTs ? ` (reply to ${parent})` : "";
    lines.push(`slack ${i}${reply}: ${m.author}: ${m.text}${reactionSuffix(m.reactions)}`);
  });
  for (const m of msgs.filter((x) => !x.isBot)) lines.push(`slack unremovable: ${m.author}: ${m.text}`);
  return lines;
}

function issueLines(key: string, f: { title: string; description: string; state: string; due: string | null; assignee: string; labels: string[]; comments: number }): string[] {
  return [
    `linear ${key}: title = ${f.title}`,
    `linear ${key}: description = ${norm(f.description)}`,
    `linear ${key}: state = ${f.state}`,
    `linear ${key}: due = ${f.due ?? "none"}`,
    `linear ${key}: assignee = ${f.assignee}`,
    `linear ${key}: labels = ${[...f.labels].sort().join(", ")}`,
    `linear ${key}: comments = ${f.comments}`,
  ];
}

const blockLine = (title: string, i: number, b: Block) => `notion "${title}" #${i}: ${b.type}${b.checked ? " [x]" : ""}: ${b.text}`;

/** What the three workspaces should contain right now. */
export function expectedSnapshot(fx: Fixture, r: Resolved): string[] {
  const out = slackLines(fx, [], "want");
  for (const i of fx.issues) {
    const w = wantedIssue(fx, r, i);
    const assignee = i.owner && r.linearUserIds[i.owner] ? persona(fx, i.owner).name : "unassigned";
    out.push(...issueLines(i.key, { title: w.title, description: w.description, state: w.stateName, due: w.dueDate, assignee, labels: w.labels, comments: 0 }));
  }
  for (const p of fx.pages) p.blocks.forEach((b, i) => out.push(blockLine(p.title, i, b)));
  return out;
}

/** What the three workspaces contain right now, in the same line format. */
export async function takeSnapshot(ports: Ports, fx: Fixture, r: Resolved): Promise<string[]> {
  const out = slackLines(fx, await ports.slack.messages(r.slackChannelId), "got");

  const nameById = new Map<string, string>();
  for (const p of fx.personas) if (r.linearUserIds[p.key]) nameById.set(r.linearUserIds[p.key]!, p.name);
  const known = new Set(fx.issues.map((i) => i.key));
  const seen = new Set<string>();
  for (const i of await ports.linear.issues(r.projectId)) {
    const key = markerKey(i.description);
    if (key && known.has(key) && !seen.has(key)) {
      seen.add(key);
      const assignee = i.assigneeId ? (nameById.get(i.assigneeId) ?? `someone else (${i.assigneeId})`) : "unassigned";
      out.push(...issueLines(key, { title: i.title, description: i.description, state: i.state, due: i.dueDate, assignee, labels: i.labels, comments: i.comments.length }));
    } else {
      out.push(`linear extra issue: ${i.identifier} "${i.title}"`);
    }
  }

  const children = await ports.notion.childPages(r.notionRootId);
  for (const p of fx.pages) {
    const page = children.find((c) => c.title === p.title);
    if (page) (await ports.notion.blocks(page.id)).forEach((b, i) => out.push(blockLine(p.title, i, b)));
  }
  return out;
}

export interface Diff {
  /** In the fixture but not in the workspace. */
  missing: string[];
  /** In the workspace but not in the fixture. */
  unexpected: string[];
}

export function diffSnapshots(want: string[], got: string[]): Diff {
  const w = new Set(want);
  const g = new Set(got);
  return { missing: want.filter((l) => !g.has(l)), unexpected: got.filter((l) => !w.has(l)) };
}

export const isClean = (d: Diff) => d.missing.length === 0 && d.unexpected.length === 0;

// ------------------------------------------------------------------ config

/** A config.yaml for this synthetic engagement, plus what could not be filled in. */
export function renderConfig(fx: Fixture, r: Resolved): { yaml: string; notes: string[] } {
  const notes: string[] = [];
  const roster: { name: string; role: string; slack: string | null; linear: string | null }[] = fx.personas.map((p) => {
    if (!r.slackIds[p.key]) notes.push(`No Slack member is named "${p.name}" (${p.role.replace("_", " ")}). Invite one, set their display name to "${p.name}", and run seed-demo again.`);
    if ((p.role === "engineer" || p.role === "lead") && !r.linearUserIds[p.key]) {
      notes.push(`No Linear member is named "${p.name}". Issues owned by ${p.name} are assigned to nobody; the owner is written at the top of each issue description.`);
    }
    return { name: p.name, role: p.role, slack: r.slackIds[p.key] ?? null, linear: r.linearUserIds[p.key] ?? null };
  });
  roster.push({ name: "PM (you)", role: "pm", slack: r.pmSlackUserId, linear: null });

  const doc = {
    engagements: [
      {
        name: fx.engagementName,
        slack_channel_id: r.slackChannelId,
        pm_slack_user_id: r.pmSlackUserId,
        linear: {
          team_key: r.teamKey,
          project_id: r.projectId,
          states: Object.fromEntries(fx.linear.customStates.map((s) => [s.key, s.name])),
        },
        notion: { page_ids: [r.notionRootId] },
        roster,
        lead_confirmation_required: ["scope", "delivery_date", "version"],
      },
    ],
    automation: ["link_reply_to_task"],
    follow_up_reminder_hour: 9,
  };
  const header = "# Generated by seed-demo for the synthetic Kestrel Lend engagement. Copy to config.yaml.\n";
  return { yaml: header + stringify(doc), notes };
}
