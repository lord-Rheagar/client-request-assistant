import type { Block, IssueInput, LinearIssue, LinearPort, LinearState, NotionPort, Ports, SlackMessage, SlackPort } from "../../src/seed/types.ts";

/** In-memory stand-ins for the three services. They keep the rules that matter to seed and reset. */

export class FakeSlack implements SlackPort {
  msgs: SlackMessage[] = [];
  members = new Map<string, string>(); // lower-cased name -> id
  invited = new Set<string>();
  private n = 0;
  channelCreated = 0;

  async ensureChannel(name: string) {
    this.channelCreated++;
    return { id: "C0SYNTH0001", name };
  }
  async findUsers(names: string[]) {
    return new Map(names.map((n) => n.toLowerCase()).filter((n) => this.members.has(n)).map((n) => [n, this.members.get(n)!]));
  }
  async invite(_c: string, userId: string) {
    this.invited.add(userId);
  }
  async messages() {
    const top = this.msgs.filter((m) => !m.threadTs);
    return top.flatMap((m) => [m, ...this.msgs.filter((r) => r.threadTs === m.ts)]);
  }
  async post(_c: string, m: { text: string; author: string; icon?: string; threadTs?: string; waitMs?: number }) {
    const ts = `1700000000.${String(++this.n).padStart(6, "0")}`;
    this.msgs.push({ ts, threadTs: m.threadTs ?? null, author: m.author, isBot: true, text: m.text, reactions: [] });
    return ts;
  }
  async update(_c: string, ts: string, text: string) {
    this.msgs.find((x) => x.ts === ts)!.text = text;
  }
  async react(_c: string, ts: string, name: string) {
    const m = this.msgs.find((x) => x.ts === ts)!;
    if (!m.reactions.includes(name)) m.reactions.push(name);
  }
  async remove(_c: string, ts: string) {
    const m = this.msgs.find((x) => x.ts === ts);
    if (m && !m.isBot) throw new Error("cant_delete_message: a bot cannot delete a person's message");
    this.msgs = this.msgs.filter((x) => x.ts !== ts);
  }
  /** Test helper: something a person typed in the channel. */
  humanSays(text: string, threadTs: string | null = null) {
    this.msgs.push({ ts: `1700000001.${String(++this.n).padStart(6, "0")}`, threadTs, author: "U0HUMAN001", isBot: false, text, reactions: [] });
  }
}

interface RawIssue extends LinearIssue {
  archived: boolean;
}

export class FakeLinear implements LinearPort {
  teamCreated = 0;
  stateRows: LinearState[] = [
    { id: "st-backlog", name: "Backlog", type: "backlog", position: 0 },
    { id: "st-todo", name: "Todo", type: "unstarted", position: 1 },
    { id: "st-prog", name: "In Progress", type: "started", position: 2 },
    { id: "st-done", name: "Done", type: "completed", position: 3 },
    { id: "st-cancel", name: "Canceled", type: "canceled", position: 4 },
  ];
  labelRows: { id: string; name: string }[] = [];
  users = new Map<string, string>();
  raw: RawIssue[] = [];
  private n = 0;
  private commentN = 0;

  async ensureTeam(key: string, _name?: string) {
    this.teamCreated++;
    return { id: "team-1", key };
  }
  async states() {
    return this.stateRows;
  }
  async ensureState(_t: string, name: string, type: string) {
    let s = this.stateRows.find((x) => x.name === name);
    if (!s) {
      s = { id: `st-${name}`, name, type, position: 10 + this.stateRows.length };
      this.stateRows.push(s);
    }
    return s;
  }
  async ensureLabel(_t: string, name: string) {
    let l = this.labelRows.find((x) => x.name === name);
    if (!l) {
      l = { id: `lb-${name}`, name };
      this.labelRows.push(l);
    }
    return l;
  }
  async ensureProject(_t: string, name: string) {
    return { id: "proj-1", name };
  }
  async findUsers(names: string[]) {
    return new Map(names.map((n) => n.toLowerCase()).filter((n) => this.users.has(n)).map((n) => [n, this.users.get(n)!]));
  }
  async issues() {
    return this.raw.filter((i) => !i.archived).map(({ archived: _a, ...i }) => structuredClone(i));
  }
  async createIssue(i: IssueInput & { teamId: string; projectId: string }) {
    const identifier = `KES-${++this.n}`;
    this.raw.push({
      id: `iss-${this.n}`,
      identifier,
      title: i.title,
      description: i.description,
      state: this.stateRows.find((s) => s.id === i.stateId)!.name,
      dueDate: i.dueDate,
      assigneeId: i.assigneeId,
      labels: i.labelIds.map((id) => this.labelRows.find((l) => l.id === id)!.name),
      comments: [],
      archived: false,
    });
    return { id: `iss-${this.n}`, identifier };
  }
  async updateIssue(id: string, p: Partial<IssueInput>) {
    const i = this.raw.find((x) => x.id === id)!;
    if (p.title !== undefined) i.title = p.title;
    if (p.description !== undefined) i.description = p.description;
    if (p.stateId !== undefined) i.state = this.stateRows.find((s) => s.id === p.stateId)!.name;
    if (p.assigneeId !== undefined) i.assigneeId = p.assigneeId;
    if (p.dueDate !== undefined) i.dueDate = p.dueDate;
    if (p.labelIds !== undefined) i.labels = p.labelIds.map((l) => this.labelRows.find((x) => x.id === l)!.name);
  }
  async archiveIssue(id: string) {
    this.raw.find((x) => x.id === id)!.archived = true;
  }
  async deleteComment(id: string) {
    for (const i of this.raw) i.comments = i.comments.filter((c) => c.id !== id);
  }
  /** Test helpers: what a scenario run might do. */
  find(titlePart: string) {
    return this.raw.find((i) => !i.archived && i.title.includes(titlePart))!;
  }
  comment(titlePart: string, body: string) {
    this.find(titlePart).comments.push({ id: `c-${++this.commentN}`, body });
  }
  addPlainIssue(title: string) {
    this.raw.push({ id: `iss-x${++this.n}`, identifier: `KES-${100 + this.n}`, title, description: "made by a scenario", state: "Todo", dueDate: null, assigneeId: null, labels: [], comments: [], archived: false });
  }
}

export class FakeNotion implements NotionPort {
  rootTitle = "Kestrel (synthetic) test root";
  pages: { id: string; title: string; blocks: Block[] }[] = [];
  private n = 0;
  async pageTitle() {
    return this.rootTitle;
  }
  async childPages() {
    return this.pages.map((p) => ({ id: p.id, title: p.title }));
  }
  async createPage(_p: string, title: string, blocks: Block[]) {
    const id = `page-${++this.n}`;
    this.pages.push({ id, title, blocks: structuredClone(blocks) });
    return id;
  }
  async blocks(id: string) {
    return structuredClone(this.pages.find((p) => p.id === id)!.blocks);
  }
  async replaceBlocks(id: string, blocks: Block[]) {
    this.pages.find((p) => p.id === id)!.blocks = structuredClone(blocks);
  }
}

export function fakeWorld() {
  const slack = new FakeSlack();
  const linear = new FakeLinear();
  const notion = new FakeNotion();
  slack.members = new Map([["dana", "U0DANA0001"], ["tomas", "U0TOMAS001"], ["ruth", "U0RUTH0001"], ["sam", "U0SAM00001"]]);
  linear.users = new Map([["tomas", "lin-tomas"], ["ruth", "lin-ruth"]]);
  const ports: Ports = { slack, linear, notion };
  return { slack, linear, notion, ports };
}

export const INPUTS = { notionRootPageId: "0123456789abcdef0123456789abcdef", pmSlackUserId: "U0PM000001" };
