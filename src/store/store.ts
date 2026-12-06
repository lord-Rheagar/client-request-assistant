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
 * SQLite store for the Slack skeleton: event dedupe, cards, and the button log.
 * Phase 5 and 6 add requests, approvals and follow-ups to the same file.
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

  deleteCard(id: number): void {
    this.db.prepare(`DELETE FROM cards WHERE id = ?`).run(id);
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
}
