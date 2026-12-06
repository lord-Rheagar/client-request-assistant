/**
 * What the agent has actually seen while handling one message. Read tools add to it; the policy reads it.
 * A citation the ledger does not hold was never returned by a tool, so rule 2 rejects it.
 */

export type SourceKind = "slack" | "linear" | "notion";

export interface SeenSource {
  ref: string;
  kind: SourceKind;
  /** Text the source showed (message, issue title + description + comments, page text). Used by rule 4. */
  text: string;
  /** Link a person can open, when known. */
  url?: string;
}

export class SourceLedger {
  private readonly seen = new Map<string, SeenSource>();

  add(s: SeenSource): void {
    const prev = this.seen.get(s.ref);
    // Keep the longest text: get_linear_issue returns more than search_linear for the same issue.
    if (!prev || s.text.length > prev.text.length) this.seen.set(s.ref, { ...s, url: s.url ?? prev?.url });
  }

  has(ref: string): boolean {
    return this.seen.has(ref);
  }

  get(ref: string): SeenSource | undefined {
    return this.seen.get(ref);
  }

  /** Linear identifiers the tools returned, which are therefore inside the engagement's scope. */
  issues(): Set<string> {
    return new Set([...this.seen.values()].filter((s) => s.kind === "linear").map((s) => s.ref.slice("linear:".length)));
  }

  all(): SeenSource[] {
    return [...this.seen.values()];
  }
}

export const slackRef = (ts: string) => `slack:${ts}`;
export const linearRef = (identifier: string) => `linear:${identifier}`;
export const notionRef = (pageId: string) => `notion:${pageId.replace(/-/g, "").toLowerCase()}`;
