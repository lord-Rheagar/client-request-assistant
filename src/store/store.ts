import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type EventStatus = "pending" | "done" | "ignored" | "failed";
export type CardStatus = "open" | "approved" | "rejected";

export interface StoredEvent {
  eventId: string;
  kind: string;
  channel: string;
  ts: string;
  payload: string;
  status: EventStatus;
  note: string | null;
}

export interface Card {
  id: number;
  engagement: string;
  source: "event" | "shortcut";
  channel: string;
  messageTs: string;
  threadTs: string | null;
  author: string | null;
  text: string;
  permalink: string | null;
  pmUserId: string;
  dmChannel: string | null;
  dmTs: string | null;
  draft: string;
  status: CardStatus;
}

export interface LogEntry {
  id: number;
  cardId: number;
  userId: string;
  action: string;
  allowed: boolean;
  detail: string | null;
  at: string;
}

type CardRow = Record<string, unknown>;

/** What the agent produced for a card: the raw outcome, the proposal, the sources it read, and the policy decision. */
export interface Analysis {
  cardId: number;
  kind: "proposal" | "fallback";
  /** JSON of the AgentOutcome (stats, fallback text). */
  outcome: unknown;
  proposal: unknown | null;
  /** The ledger's entries (SeenSource[]), so the policy can be run again later with the same evidence. */
  sources: unknown[];
  decision: unknown | null;
  pmChoice: unknown | null;
}

export type ActionBucket = "automatic" | "approval" | "awaiting";
/** proposed: waits for Approve. waiting: waits for a PM choice (rule 6). running / done / failed: execution. skipped: rejected or left out. */
export type ActionStatus = "proposed" | "waiting" | "running" | "done" | "failed" | "skipped";

export interface CardAction {
  id: number;
  cardId: number;
  position: number;
  bucket: ActionBucket;
  /** The action as it will run (the PM's edits applied). */
  action: unknown;
  /** The action as the model proposed it. */
  original: unknown;
  flags: string[];
  included: boolean;
  status: ActionStatus;
  result: string | null;
}

export interface AuditEntry {
  id: number;
  channel: string | null;
  messageTs: string | null;
  cardId: number | null;
  kind: string;
  detail: unknown;
  at: string;
}

export interface FollowUp {
  id: number;
  cardId: number;
  dueDate: string;
  what: string;
  issue: string | null;
  status: string;
}

/** One client request: a thread in the client channel, and everything handled in it (build plan 6). */
export interface RequestRecord {
  id: number;
  engagement: string;
  channel: string;
  rootTs: string;
  /** open: needs follow-through. resolved: answered already, nothing to do. closed: the PM closed it. */
  status: "open" | "resolved" | "closed";
  issue: string | null;
  summary: string | null;
  permalink: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: string | null;
}

export interface RequestMessage {
  requestId: number;
  messageTs: string;
  author: string | null;
  text: string;
  at: string;
}

export interface HealthState {
  service: string;
  ok: boolean;
  since: string;
  detail: string | null;
  alerted: boolean;
  checkedAt: string;
}

const toRequest = (r: CardRow): RequestRecord => ({
  id: r.id as number,
  engagement: r.engagement as string,
  channel: r.channel as string,
  rootTs: r.root_ts as string,
  status: r.status as RequestRecord["status"],
  issue: (r.issue as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  permalink: (r.permalink as string | null) ?? null,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
  closedAt: (r.closed_at as string | null) ?? null,
  closedBy: (r.closed_by as string | null) ?? null,
});

const toAction = (r: CardRow): CardAction => ({
  id: r.id as number,
  cardId: r.card_id as number,
  position: r.position as number,
  bucket: r.bucket as ActionBucket,
  action: JSON.parse(r.action as string),
  original: JSON.parse(r.original as string),
  flags: JSON.parse(r.flags as string) as string[],
  included: r.included === 1,
  status: r.status as ActionStatus,
  result: (r.result as string | null) ?? null,
});

const parseOrNull = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : null);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id    TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  channel     TEXT NOT NULL,
  ts          TEXT NOT NULL,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  note        TEXT,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cards (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement  TEXT NOT NULL,
  source      TEXT NOT NULL,
  channel     TEXT NOT NULL,
  message_ts  TEXT NOT NULL,
  thread_ts   TEXT,
  author      TEXT,
  text        TEXT NOT NULL,
  permalink   TEXT,
  pm_user_id  TEXT NOT NULL,
  dm_channel  TEXT,
  dm_ts       TEXT,
  draft       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open',
  created_at  TEXT NOT NULL,
  UNIQUE (channel, message_ts)
);
CREATE TABLE IF NOT EXISTS analyses (
  card_id     INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  proposal    TEXT,
  sources     TEXT NOT NULL,
  decision    TEXT,
  pm_choice   TEXT
);
CREATE TABLE IF NOT EXISTS card_actions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id     INTEGER NOT NULL,
  position    INTEGER NOT NULL,
  bucket      TEXT NOT NULL,
  action      TEXT NOT NULL,
  original    TEXT NOT NULL,
  flags       TEXT NOT NULL,
  included    INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL,
  result      TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel     TEXT,
  message_ts  TEXT,
  card_id     INTEGER,
  kind        TEXT NOT NULL,
  detail      TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS follow_ups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id     INTEGER NOT NULL,
  due_date    TEXT NOT NULL,
  what        TEXT NOT NULL,
  issue       TEXT,
  status      TEXT NOT NULL DEFAULT 'open',
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement  TEXT NOT NULL,
  channel     TEXT NOT NULL,
  root_ts     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open',
  issue       TEXT,
  summary     TEXT,
  permalink   TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  closed_at   TEXT,
  closed_by   TEXT,
  UNIQUE (channel, root_ts)
);
CREATE TABLE IF NOT EXISTS request_messages (
  request_id  INTEGER NOT NULL,
  message_ts  TEXT NOT NULL,
  author      TEXT,
  text        TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (request_id, message_ts)
);
CREATE TABLE IF NOT EXISTS card_requests (
  card_id     INTEGER PRIMARY KEY,
  request_id  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS health (
  service     TEXT PRIMARY KEY,
  ok          INTEGER NOT NULL,
  since       TEXT NOT NULL,
  detail      TEXT,
  alerted     INTEGER NOT NULL DEFAULT 0,
  checked_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS card_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id   INTEGER NOT NULL,
  user_id   TEXT NOT NULL,
  action    TEXT NOT NULL,
  allowed   INTEGER NOT NULL,
  detail    TEXT,
  at        TEXT NOT NULL
);
`;

const toCard = (r: CardRow): Card => ({
  id: r.id as number,
  engagement: r.engagement as string,
  source: r.source as Card["source"],
  channel: r.channel as string,
  messageTs: r.message_ts as string,
  threadTs: (r.thread_ts as string | null) ?? null,
  author: (r.author as string | null) ?? null,
  text: r.text as string,
  permalink: (r.permalink as string | null) ?? null,
  pmUserId: r.pm_user_id as string,
  dmChannel: (r.dm_channel as string | null) ?? null,
  dmTs: (r.dm_ts as string | null) ?? null,
  draft: r.draft as string,
  status: r.status as CardStatus,
});

export type NewCard = Pick<
  Card,
  "engagement" | "source" | "channel" | "messageTs" | "threadTs" | "author" | "text" | "permalink" | "pmUserId" | "draft"
>;

/**
 * SQLite store: event dedupe, cards, the button log, the agent's analysis of each card, the actions on
 * each card and their results, follow-ups, and the audit log. Phase 6 adds requests to the same file.
 */
export class Store {
  private db: Database.Database;
  private now: () => string;

  constructor(path: string, now: () => string = () => new Date().toISOString()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.now = now;
  }

  close(): void {
    this.db.close();
  }

  /** Stores the event once. Returns false when this event id was seen before (a Slack retry). */
  recordEvent(e: { eventId: string; kind: string; channel: string; ts: string; payload: unknown }): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO events (event_id, kind, channel, ts, payload, received_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(e.eventId, e.kind, e.channel, e.ts, JSON.stringify(e.payload), this.now());
    return r.changes === 1;
  }

  getEvent(eventId: string): StoredEvent | null {
    const r = this.db.prepare(`SELECT * FROM events WHERE event_id = ?`).get(eventId) as CardRow | undefined;
    if (!r) return null;
    return {
      eventId: r.event_id as string,
      kind: r.kind as string,
      channel: r.channel as string,
      ts: r.ts as string,
      payload: r.payload as string,
      status: r.status as EventStatus,
      note: (r.note as string | null) ?? null,
    };
  }

  /** Events accepted but not finished, for re-running after a restart. Oldest first. */
  pendingEvents(): StoredEvent[] {
    const ids = this.db.prepare(`SELECT event_id FROM events WHERE status = 'pending' ORDER BY received_at, rowid`).all() as {
      event_id: string;
    }[];
    return ids.map((i) => this.getEvent(i.event_id)!);
  }

  finishEvent(eventId: string, status: Exclude<EventStatus, "pending">, note: string | null = null): void {
    this.db.prepare(`UPDATE events SET status = ?, note = ? WHERE event_id = ?`).run(status, note, eventId);
  }

  cardForMessage(channel: string, messageTs: string): Card | null {
    const r = this.db.prepare(`SELECT * FROM cards WHERE channel = ? AND message_ts = ?`).get(channel, messageTs) as
      | CardRow
      | undefined;
    return r ? toCard(r) : null;
  }

  getCard(id: number): Card | null {
    const r = this.db.prepare(`SELECT * FROM cards WHERE id = ?`).get(id) as CardRow | undefined;
    return r ? toCard(r) : null;
  }

  /** Inserts a card. Returns null when the message already has one (the unique key is channel + ts). */
  insertCard(c: NewCard): Card | null {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO cards (engagement, source, channel, message_ts, thread_ts, author, text, permalink, pm_user_id, draft, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.engagement, c.source, c.channel, c.messageTs, c.threadTs, c.author, c.text, c.permalink, c.pmUserId, c.draft, this.now());
    return r.changes === 1 ? this.getCard(Number(r.lastInsertRowid)) : null;
  }

  /** Removes a card and what belongs to it (used when its DM could not be sent, so a retry starts clean). */
  deleteCard(id: number): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM card_actions WHERE card_id = ?`).run(id);
      this.db.prepare(`DELETE FROM analyses WHERE card_id = ?`).run(id);
      this.db.prepare(`DELETE FROM cards WHERE id = ?`).run(id);
    })();
  }

  setCardMessage(id: number, dmChannel: string, dmTs: string): void {
    this.db.prepare(`UPDATE cards SET dm_channel = ?, dm_ts = ? WHERE id = ?`).run(dmChannel, dmTs, id);
  }

  setDraft(id: number, draft: string): void {
    this.db.prepare(`UPDATE cards SET draft = ? WHERE id = ?`).run(draft, id);
  }

  setStatus(id: number, status: CardStatus): void {
    this.db.prepare(`UPDATE cards SET status = ? WHERE id = ?`).run(status, id);
  }

  logAction(e: { cardId: number; userId: string; action: string; allowed: boolean; detail?: string | null }): void {
    this.db
      .prepare(`INSERT INTO card_log (card_id, user_id, action, allowed, detail, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(e.cardId, e.userId, e.action, e.allowed ? 1 : 0, e.detail ?? null, this.now());
  }

  actionLog(cardId?: number): LogEntry[] {
    const rows = (
      cardId === undefined
        ? this.db.prepare(`SELECT * FROM card_log ORDER BY id`).all()
        : this.db.prepare(`SELECT * FROM card_log WHERE card_id = ? ORDER BY id`).all(cardId)
    ) as CardRow[];
    return rows.map((r) => ({
      id: r.id as number,
      cardId: r.card_id as number,
      userId: r.user_id as string,
      action: r.action as string,
      allowed: r.allowed === 1,
      detail: (r.detail as string | null) ?? null,
      at: r.at as string,
    }));
  }

  /** Moves an open card to approved or rejected. False when it was already decided (a double click). */
  decideCard(id: number, status: Exclude<CardStatus, "open">): boolean {
    return this.db.prepare(`UPDATE cards SET status = ? WHERE id = ? AND status = 'open'`).run(status, id).changes === 1;
  }

  // ---------------------------------------------------------------- analysis

  saveAnalysis(a: Analysis): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO analyses (card_id, kind, outcome, proposal, sources, decision, pm_choice) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.cardId,
        a.kind,
        JSON.stringify(a.outcome),
        a.proposal == null ? null : JSON.stringify(a.proposal),
        JSON.stringify(a.sources),
        a.decision == null ? null : JSON.stringify(a.decision),
        a.pmChoice == null ? null : JSON.stringify(a.pmChoice),
      );
  }

  getAnalysis(cardId: number): Analysis | null {
    const r = this.db.prepare(`SELECT * FROM analyses WHERE card_id = ?`).get(cardId) as CardRow | undefined;
    if (!r) return null;
    return {
      cardId,
      kind: r.kind as Analysis["kind"],
      outcome: JSON.parse(r.outcome as string),
      proposal: parseOrNull(r.proposal),
      sources: JSON.parse(r.sources as string) as unknown[],
      decision: parseOrNull(r.decision),
      pmChoice: parseOrNull(r.pm_choice),
    };
  }

  // ---------------------------------------------------------------- card actions

  /** Replaces the card's actions that have not run, keeping those that ran (done or failed). */
  replacePendingActions(
    cardId: number,
    items: { bucket: ActionBucket; action: unknown; flags: string[]; status: ActionStatus }[],
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM card_actions WHERE card_id = ? AND status IN ('proposed', 'waiting', 'skipped')`).run(cardId);
      const max = (this.db.prepare(`SELECT COALESCE(MAX(position), 0) AS m FROM card_actions WHERE card_id = ?`).get(cardId) as { m: number }).m;
      const ins = this.db.prepare(
        `INSERT INTO card_actions (card_id, position, bucket, action, original, flags, status) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      items.forEach((it, i) =>
        ins.run(cardId, max + i + 1, it.bucket, JSON.stringify(it.action), JSON.stringify(it.action), JSON.stringify(it.flags), it.status),
      );
    });
    tx();
  }

  cardActions(cardId: number): CardAction[] {
    return (this.db.prepare(`SELECT * FROM card_actions WHERE card_id = ? ORDER BY position`).all(cardId) as CardRow[]).map(toAction);
  }

  /** Saves the PM's edit of one action and whether it is included. Only while it waits for approval. */
  editAction(id: number, action: unknown, included: boolean): boolean {
    return (
      this.db
        .prepare(`UPDATE card_actions SET action = ?, included = ? WHERE id = ? AND status = 'proposed'`)
        .run(JSON.stringify(action), included ? 1 : 0, id).changes === 1
    );
  }

  /** Claims an action for execution. False when it is not in the expected state, so nothing runs twice. */
  claimAction(id: number, from: ActionStatus = "proposed"): boolean {
    return this.db.prepare(`UPDATE card_actions SET status = 'running' WHERE id = ? AND status = ?`).run(id, from).changes === 1;
  }

  finishAction(id: number, status: "done" | "failed" | "skipped", result: string | null): void {
    this.db.prepare(`UPDATE card_actions SET status = ?, result = ? WHERE id = ?`).run(status, result, id);
  }

  /** Marks every action of the card that has not run as skipped (Reject). */
  skipPendingActions(cardId: number, why: string): void {
    this.db
      .prepare(`UPDATE card_actions SET status = 'skipped', result = ? WHERE card_id = ? AND status IN ('proposed', 'waiting')`)
      .run(why, cardId);
  }

  // ---------------------------------------------------------------- follow-ups

  addFollowUp(f: { cardId: number; dueDate: string; what: string; issue: string | null }): number {
    const r = this.db
      .prepare(`INSERT INTO follow_ups (card_id, due_date, what, issue, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(f.cardId, f.dueDate, f.what, f.issue, this.now());
    return Number(r.lastInsertRowid);
  }

  followUps(): FollowUp[] {
    return (this.db.prepare(`SELECT * FROM follow_ups ORDER BY due_date, id`).all() as CardRow[]).map((r) => ({
      id: r.id as number,
      cardId: r.card_id as number,
      dueDate: r.due_date as string,
      what: r.what as string,
      issue: (r.issue as string | null) ?? null,
      status: r.status as string,
    }));
  }

  // ---------------------------------------------------------------- audit

  /** Every tool call, proposal, rule decision, approval and write (build plan 6). */
  audit(e: { kind: string; detail: unknown; channel?: string | null; messageTs?: string | null; cardId?: number | null }): void {
    this.db
      .prepare(`INSERT INTO audit (channel, message_ts, card_id, kind, detail, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(e.channel ?? null, e.messageTs ?? null, e.cardId ?? null, e.kind, JSON.stringify(e.detail), this.now());
  }

  auditLog(filter: { cardId?: number; messageTs?: string } = {}): AuditEntry[] {
    const rows = (
      filter.cardId !== undefined
        ? this.db.prepare(`SELECT * FROM audit WHERE card_id = ? ORDER BY id`).all(filter.cardId)
        : filter.messageTs !== undefined
          ? this.db.prepare(`SELECT * FROM audit WHERE message_ts = ? ORDER BY id`).all(filter.messageTs)
          : this.db.prepare(`SELECT * FROM audit ORDER BY id`).all()
    ) as CardRow[];
    return rows.map((r) => ({
      id: r.id as number,
      channel: (r.channel as string | null) ?? null,
      messageTs: (r.message_ts as string | null) ?? null,
      cardId: (r.card_id as number | null) ?? null,
      kind: r.kind as string,
      detail: JSON.parse(r.detail as string),
      at: r.at as string,
    }));
  }

  // ---------------------------------------------------------------- requests

  /**
   * The request for a thread: found by its first message, created when new. Returns whether it was created.
   * A closed or resolved request that gets a new message in its thread opens again.
   */
  requestForThread(r: { engagement: string; channel: string; rootTs: string; permalink: string | null }): { request: RequestRecord; created: boolean } {
    const now = this.now();
    const ins = this.db
      .prepare(`INSERT OR IGNORE INTO requests (engagement, channel, root_ts, permalink, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(r.engagement, r.channel, r.rootTs, r.permalink, now, now);
    const row = this.db.prepare(`SELECT * FROM requests WHERE channel = ? AND root_ts = ?`).get(r.channel, r.rootTs) as CardRow;
    return { request: toRequest(row), created: ins.changes === 1 };
  }

  getRequest(id: number): RequestRecord | null {
    const r = this.db.prepare(`SELECT * FROM requests WHERE id = ?`).get(id) as CardRow | undefined;
    return r ? toRequest(r) : null;
  }

  requests(filter: { status?: RequestRecord["status"]; engagement?: string } = {}): RequestRecord[] {
    const rows = this.db.prepare(`SELECT * FROM requests ORDER BY updated_at DESC, id DESC`).all() as CardRow[];
    return rows
      .map(toRequest)
      .filter((r) => (!filter.status || r.status === filter.status) && (!filter.engagement || r.engagement === filter.engagement));
  }

  /** Attaches a message to a request (idempotent) and marks the request updated. */
  addRequestMessage(m: { requestId: number; messageTs: string; author: string | null; text: string }): void {
    const now = this.now();
    this.db
      .prepare(`INSERT OR IGNORE INTO request_messages (request_id, message_ts, author, text, at) VALUES (?, ?, ?, ?, ?)`)
      .run(m.requestId, m.messageTs, m.author, m.text, now);
    this.db.prepare(`UPDATE requests SET updated_at = ? WHERE id = ?`).run(now, m.requestId);
  }

  requestMessages(requestId: number): RequestMessage[] {
    return (this.db.prepare(`SELECT * FROM request_messages WHERE request_id = ? ORDER BY message_ts`).all(requestId) as CardRow[]).map((r) => ({
      requestId: r.request_id as number,
      messageTs: r.message_ts as string,
      author: (r.author as string | null) ?? null,
      text: r.text as string,
      at: r.at as string,
    }));
  }

  updateRequest(id: number, p: { status?: RequestRecord["status"]; issue?: string | null; summary?: string | null }): void {
    const cur = this.getRequest(id);
    if (!cur) return;
    this.db
      .prepare(`UPDATE requests SET status = ?, issue = ?, summary = ?, updated_at = ? WHERE id = ?`)
      .run(p.status ?? cur.status, p.issue !== undefined ? p.issue : cur.issue, p.summary !== undefined ? p.summary : cur.summary, this.now(), id);
  }

  /** Closes an open request; its open follow-ups are cancelled. False when it was not open. */
  closeRequest(id: number, by: string): boolean {
    const now = this.now();
    let closed = false;
    this.db.transaction(() => {
      closed =
        this.db.prepare(`UPDATE requests SET status = 'closed', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ? AND status = 'open'`).run(now, by, now, id)
          .changes === 1;
      if (closed) {
        this.db
          .prepare(`UPDATE follow_ups SET status = 'cancelled' WHERE status = 'open' AND card_id IN (SELECT card_id FROM card_requests WHERE request_id = ?)`)
          .run(id);
      }
    })();
    return closed;
  }

  linkCardToRequest(cardId: number, requestId: number): void {
    this.db.prepare(`INSERT OR REPLACE INTO card_requests (card_id, request_id) VALUES (?, ?)`).run(cardId, requestId);
  }

  requestForCard(cardId: number): RequestRecord | null {
    const r = this.db.prepare(`SELECT request_id FROM card_requests WHERE card_id = ?`).get(cardId) as { request_id: number } | undefined;
    return r ? this.getRequest(r.request_id) : null;
  }

  cardsForRequest(requestId: number): Card[] {
    const ids = this.db.prepare(`SELECT card_id FROM card_requests WHERE request_id = ? ORDER BY card_id`).all(requestId) as { card_id: number }[];
    return ids.map((i) => this.getCard(i.card_id)).filter((c): c is Card => c !== null);
  }

  cardIds(): number[] {
    return (this.db.prepare(`SELECT id FROM cards ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
  }

  openCards(): Card[] {
    return (this.db.prepare(`SELECT * FROM cards WHERE status = 'open' ORDER BY id DESC`).all() as CardRow[]).map(toCard);
  }

  // ---------------------------------------------------------------- follow-up state

  /** Moves a follow-up out of 'open' (reminded or cancelled). False when it was not open, so a reminder goes once. */
  settleFollowUp(id: number, status: "reminded" | "cancelled"): boolean {
    return this.db.prepare(`UPDATE follow_ups SET status = ? WHERE id = ? AND status = 'open'`).run(status, id).changes === 1;
  }

  // ---------------------------------------------------------------- connection health

  getHealth(service: string): HealthState | null {
    const r = this.db.prepare(`SELECT * FROM health WHERE service = ?`).get(service) as CardRow | undefined;
    if (!r) return null;
    return {
      service,
      ok: r.ok === 1,
      since: r.since as string,
      detail: (r.detail as string | null) ?? null,
      alerted: r.alerted === 1,
      checkedAt: r.checked_at as string,
    };
  }

  setHealth(h: Omit<HealthState, "checkedAt">): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO health (service, ok, since, detail, alerted, checked_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(h.service, h.ok ? 1 : 0, h.since, h.detail, h.alerted ? 1 : 0, this.now());
  }

  allHealth(): HealthState[] {
    return (this.db.prepare(`SELECT service FROM health ORDER BY service`).all() as { service: string }[]).map((r) => this.getHealth(r.service)!);
  }
}
