/** Fixture shapes and the three service ports used by seed, reset and verify. */

export type Role = "client" | "engineer" | "lead" | "incident_responder";

export interface Persona {
  key: string;
  name: string;
  role: Role;
  title: string;
  /** Slack emoji shortcode shown as the persona's avatar, for example ":briefcase:". */
  icon: string;
}

/** Logical states. Default ones resolve by Linear state type; the last two are created by the seed. */
export type StateKey = "backlog" | "todo" | "in_progress" | "done" | "pending_verification" | "needs_lead";

export interface IssueFixture {
  key: string;
  title: string;
  body: string;
  state: StateKey;
  /** Persona key, or null for an issue nobody owns. */
  owner: string | null;
  /** YYYY-MM-DD */
  due: string | null;
  labels: string[];
}

export interface Block {
  type: "h2" | "p" | "bullet" | "todo";
  text: string;
  /** Only for type "todo". */
  checked?: boolean;
}

export interface PageFixture {
  key: string;
  title: string;
  blocks: Block[];
}

export interface SlackFixture {
  key: string;
  /** Persona key, or "notice" for the first message. */
  as: string;
  text: string;
  /** Key of the message this replies to. */
  thread?: string;
  /** Emoji names the bot adds to the message, for example "white_check_mark" or "+1". Use names Slack does not rename. */
  reactions?: string[];
  /** The text first posted; the message is then edited to `text`, so it shows "(edited)". */
  editedFrom?: string;
  /** How long a real person would take before the next message. Default "normal". */
  pace?: "quick" | "normal" | "slow";
}

export interface Fixture {
  engagementName: string;
  slackChannelName: string;
  linear: {
    teamKey: string;
    teamName: string;
    projectName: string;
    projectDescription: string;
    labels: string[];
    customStates: { key: "pending_verification" | "needs_lead"; name: string; type: "started" }[];
  };
  notionPageTitleMarker: string;
  personas: Persona[];
  issues: IssueFixture[];
  pages: PageFixture[];
  slackMessages: SlackFixture[];
}

// ------------------------------------------------------------------ ports

export interface SlackMessage {
  ts: string;
  /** ts of the parent when this is a reply. */
  threadTs: string | null;
  /** The display name the message was posted under. */
  author: string;
  /** True when this app posted it, so the seed may delete it. */
  isBot: boolean;
  text: string;
  /** Emoji names on the message, without colons. */
  reactions: string[];
  /** The Slack account that posted it, when it was a person's account (demo-say with a user token). */
  userId?: string | null;
}

export interface SlackPort {
  ensureChannel(name: string): Promise<{ id: string; name: string }>;
  /** Maps each lower-cased name to a workspace member ID. Names with no member are left out. */
  findUsers(names: string[]): Promise<Map<string, string>>;
  invite(channelId: string, userId: string): Promise<void>;
  /** All messages, top-level in time order, each followed by its replies. System messages are left out. */
  messages(channelId: string): Promise<SlackMessage[]>;
  post(channelId: string, m: { text: string; author: string; icon?: string; threadTs?: string; waitMs?: number }): Promise<string>;
  update(channelId: string, ts: string, text: string): Promise<void>;
  react(channelId: string, ts: string, name: string): Promise<void>;
  /** Deletes a message. One posted from a person's account is deleted with that person's user token, if set. */
  remove(channelId: string, ts: string, userId?: string | null): Promise<void>;
}

export interface LinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  state: string;
  dueDate: string | null;
  assigneeId: string | null;
  labels: string[];
  comments: { id: string; body: string }[];
}

export interface IssueInput {
  title: string;
  description: string;
  stateId: string;
  assigneeId: string | null;
  dueDate: string | null;
  labelIds: string[];
}

export interface LinearPort {
  ensureTeam(key: string, name: string): Promise<{ id: string; key: string }>;
  states(teamId: string): Promise<LinearState[]>;
  ensureState(teamId: string, name: string, type: string): Promise<LinearState>;
  ensureLabel(teamId: string, name: string): Promise<{ id: string; name: string }>;
  ensureProject(teamId: string, name: string, description: string): Promise<{ id: string; name: string }>;
  findUsers(names: string[]): Promise<Map<string, string>>;
  /** Not archived. */
  issues(projectId: string): Promise<LinearIssue[]>;
  createIssue(i: IssueInput & { teamId: string; projectId: string }): Promise<{ id: string; identifier: string }>;
  updateIssue(id: string, patch: Partial<IssueInput>): Promise<void>;
  archiveIssue(id: string): Promise<void>;
  deleteComment(id: string): Promise<void>;
}

export interface NotionPort {
  /** Throws when the page does not exist or is not shared with the integration. */
  pageTitle(pageId: string): Promise<string>;
  childPages(parentId: string): Promise<{ id: string; title: string }[]>;
  createPage(parentId: string, title: string, blocks: Block[]): Promise<string>;
  blocks(pageId: string): Promise<Block[]>;
  replaceBlocks(pageId: string, blocks: Block[]): Promise<void>;
}

export interface Ports {
  slack: SlackPort;
  linear: LinearPort;
  notion: NotionPort;
}
