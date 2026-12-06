import assert from "node:assert/strict";
import { test } from "node:test";
import { linearReader, slackReader } from "../../src/agent/readers.ts";
import type { FetchFn, Http } from "../../src/seed/http.ts";

/**
 * Request shapes for the real readers, from the services' API docs. Pinned against stubs only; not yet run
 * against live workspaces (phase 4 does that).
 */

function stub(answer: (url: string, body: string) => object) {
  const calls: { url: string; body: string; auth: string }[] = [];
  const f: FetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    calls.push({ url: String(url), body, auth: new Headers(init?.headers).get("authorization") ?? "" });
    return new Response(JSON.stringify(answer(String(url), body)), { status: 200 });
  }) as FetchFn;
  const http: Http = { fetch: f, sleep: async () => {} };
  return { http, calls };
}

test("slack thread: asked with a reply's ts, it fetches the whole thread from its first message", async () => {
  const { http, calls } = stub((_u, body) => {
    const ts = new URLSearchParams(body).get("ts");
    if (ts === "2.0") return { ok: true, messages: [{ ts: "2.0", thread_ts: "1.0", user: "U1", text: "reply" }] };
    return {
      ok: true,
      messages: [
        { ts: "1.0", thread_ts: "1.0", user: "U2", text: "root", reply_count: 1 },
        { ts: "2.0", thread_ts: "1.0", user: "U1", text: "reply" },
      ],
    };
  });
  const msgs = await slackReader(http, "xoxb-test").thread("C1", "2.0");
  assert.deepEqual(msgs.map((m) => [m.ts, m.threadTs, m.replyCount]), [["1.0", null, 1], ["2.0", "1.0", 0]]);
  assert.deepEqual(calls.map((c) => new URLSearchParams(c.body).get("ts")), ["2.0", "1.0"]);
  assert.equal(calls[0]!.auth, "Bearer xoxb-test");
});

test("slack recent: history before the message, oldest first, without join or system messages", async () => {
  const { http, calls } = stub(() => ({
    ok: true,
    messages: [
      { ts: "3.0", user: "U1", text: "newest" },
      { ts: "2.5", subtype: "channel_join", user: "U9", text: "joined" },
      { ts: "2.0", subtype: "bot_message", bot_id: "B1", username: "Dana (client, synthetic)", text: "persona" },
    ],
  }));
  const msgs = await slackReader(http, "t").recent("C1", "4.0", 10);
  assert.deepEqual(msgs.map((m) => m.text), ["persona", "newest"]);
  assert.equal(msgs[0]!.isBot, true);
  assert.equal(msgs[0]!.username, "Dana (client, synthetic)");
  const p = new URLSearchParams(calls[0]!.body);
  assert.deepEqual([p.get("latest"), p.get("inclusive"), p.get("limit")], ["4.0", "false", "10"]);
});

test("linear issuesInScope filters by team key and project id, and pages", async () => {
  let page = 0;
  const { http, calls } = stub(() => {
    page++;
    return {
      data: {
        issues: {
          nodes: [{ identifier: `TIC-${page}`, title: "t", description: null, dueDate: null, url: "u", state: { name: "Todo" }, assignee: null, labels: { nodes: [{ name: "review" }] } }],
          pageInfo: { hasNextPage: page === 1, endCursor: "c1" },
        },
      },
    };
  });
  const out = await linearReader(http, "lin_api_x").issuesInScope({ teamKey: "TIC", projectId: "p1" });
  assert.deepEqual(out.map((i) => i.identifier), ["TIC-1", "TIC-2"]);
  assert.deepEqual(out[0]!.labels, ["review"]);
  const v = JSON.parse(calls[0]!.body).variables;
  assert.deepEqual(v.filter, { team: { key: { eq: "TIC" } }, project: { id: { eq: "p1" } } });
  assert.equal(JSON.parse(calls[1]!.body).variables.after, "c1");
  assert.equal(calls[0]!.auth, "lin_api_x", "personal keys go without Bearer");
});

test("linear issue: maps detail, and an unknown identifier is null rather than an error", async () => {
  const { http } = stub((_u, body) => {
    const id = JSON.parse(body).variables.id;
    if (id === "TIC-404") return { errors: [{ message: "Entity not found: Issue" }] };
    return {
      data: {
        issue: {
          identifier: "TIC-33", title: "Oracle", description: "d", dueDate: "2027-01-13", url: "u",
          state: { name: "In Progress" }, assignee: { name: "Tomas" }, labels: { nodes: [] },
          team: { key: "TIC" }, project: { id: "p1" }, projectMilestone: null,
          comments: { nodes: [{ body: "c", createdAt: "2027-01-05", user: { name: "Tomas" } }] },
          relations: { nodes: [{ type: "related", relatedIssue: { identifier: "TIC-34" } }] },
        },
      },
    };
  });
  const r = linearReader(http, "k");
  const i = await r.issue("TIC-33");
  assert.equal(i!.teamKey, "TIC");
  assert.deepEqual(i!.relations, [{ type: "related", identifier: "TIC-34" }]);
  assert.equal(i!.comments[0]!.author, "Tomas");
  assert.equal(await r.issue("TIC-404"), null);
});
