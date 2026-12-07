import assert from "node:assert/strict";
import { test } from "node:test";
import { type FetchFn, type Http, ServiceError, request } from "../../src/seed/http.ts";
import { linearPort } from "../../src/seed/linear.ts";
import { notionPort } from "../../src/seed/notion.ts";
import { slackPort } from "../../src/seed/slack.ts";

/**
 * These tests pin down the requests the real ports send and how they read the answers. The shapes come
 * from the services' public API docs and have NOT been checked against live workspaces yet.
 */

interface Call {
  url: string;
  method: string;
  body: string;
  form: URLSearchParams;
  json: any;
  auth: string;
}

function stub(answer: (c: Call) => Response | object) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const f: FetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    const headers = new Headers(init?.headers);
    const call: Call = {
      url: String(url),
      method: init?.method ?? "GET",
      body,
      form: new URLSearchParams(headers.get("content-type")?.includes("form") ? body : ""),
      json: headers.get("content-type")?.includes("json") && body ? JSON.parse(body) : null,
      auth: headers.get("authorization") ?? "",
    };
    calls.push(call);
    const a = answer(call);
    return a instanceof Response ? a : new Response(JSON.stringify(a), { status: 200 });
  }) as FetchFn;
  const http: Http = { fetch: f, sleep: async (ms) => void sleeps.push(ms) };
  return { http, calls, sleeps };
}

const method = (c: Call) => c.url.split("/api/")[1];

// -------------------------------------------------------------------- http

test("a 429 waits for Retry-After and tries again", async () => {
  let n = 0;
  const s = stub(() => (++n === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : { ok: true }));
  const r = await request(s.http, "https://example.test/x");
  assert.equal(r.status, 200);
  assert.deepEqual(s.sleeps, [3000]);
});

// ------------------------------------------------------------------- Slack

test("Slack: creates the channel, or finds and joins it when the name is taken", async () => {
  const created = stub(() => ({ ok: true, channel: { id: "C1", name: "kestrel-lend-synthetic" } }));
  assert.deepEqual(await slackPort(created.http, "xoxb-t", 0).ensureChannel("kestrel-lend-synthetic"), { id: "C1", name: "kestrel-lend-synthetic" });
  assert.equal(created.calls[0]!.form.get("name"), "kestrel-lend-synthetic");
  assert.equal(created.calls[0]!.auth, "Bearer xoxb-t");

  const taken = stub((c) => {
    if (method(c) === "conversations.create") return { ok: false, error: "name_taken" };
    if (method(c) === "conversations.list") return { ok: true, channels: [{ id: "C9", name: "kestrel-lend-synthetic", is_member: false }] };
    return { ok: true };
  });
  assert.equal((await slackPort(taken.http, "xoxb-t", 0).ensureChannel("kestrel-lend-synthetic")).id, "C9");
  assert.deepEqual(taken.calls.map(method), ["conversations.create", "conversations.list", "conversations.join"]);
});

test("Slack: a missing scope is named so the user knows what to add", async () => {
  const s = stub(() => ({ ok: false, error: "missing_scope", needed: "channels:manage" }));
  await assert.rejects(slackPort(s.http, "xoxb-t", 0).ensureChannel("x-synthetic"), (e: Error) => e instanceof ServiceError && /channels:manage/.test(e.message));
});

test("Slack: posts under the persona's name, in the thread, then pauses", async () => {
  const s = stub(() => ({ ok: true, ts: "1.1" }));
  const ts = await slackPort(s.http, "xoxb-t", 1100).post("C1", { text: "hello", author: "Dana (client, synthetic)", threadTs: "0.9" });
  assert.equal(ts, "1.1");
  const f = s.calls[0]!.form;
  assert.equal(method(s.calls[0]!), "chat.postMessage");
  assert.equal(f.get("username"), "Dana (client, synthetic)");
  assert.equal(f.get("thread_ts"), "0.9");
  assert.equal(f.get("unfurl_links"), "false");
  assert.deepEqual(s.sleeps, [1100]);
});

test("Slack: reads history oldest first with replies after their parent, and skips system messages", async () => {
  const history = [
    { ts: "4", text: "later", bot_id: "B1", username: "Dana (client, synthetic)", subtype: "bot_message" },
    { ts: "3", thread_ts: "2", text: "reply also shown in channel", bot_id: "B1", username: "x" },
    { ts: "2", thread_ts: "2", reply_count: 1, text: "question", bot_id: "B1", username: "Dana (client, synthetic)", subtype: "bot_message" },
    { ts: "1.5", text: "joined", subtype: "channel_join", user: "U1" },
    { ts: "1", text: "typed by a person", user: "U0PM" },
  ];
  const s = stub((c) =>
    method(c) === "conversations.history"
      ? { ok: true, messages: history }
      : { ok: true, messages: [{ ts: "2", text: "question" }, { ts: "3", thread_ts: "2", text: "answer", bot_id: "B1", username: "Tomas (engineer, synthetic)", subtype: "bot_message" }] },
  );
  const msgs = await slackPort(s.http, "xoxb-t", 0).messages("C1");
  assert.deepEqual(
    msgs.map((m) => [m.text, m.threadTs, m.isBot]),
    [
      ["typed by a person", null, false],
      ["question", null, true],
      ["answer", "2", true],
      ["later", null, true],
    ],
  );
});

test("Slack: finds members by display name or first name, ignoring bots and deactivated accounts", async () => {
  const s = stub(() => ({
    ok: true,
    members: [
      { id: "U1", real_name: "Tomas Berg", profile: { display_name: "" } },
      { id: "U2", real_name: "Dana", deleted: true, profile: {} },
      { id: "U3", real_name: "Dana", profile: { display_name: "Dana" } },
      { id: "U4", real_name: "Ruth Bot", is_bot: true, profile: {} },
    ],
  }));
  const found = await slackPort(s.http, "xoxb-t", 0).findUsers(["Tomas", "Dana", "Ruth"]);
  assert.deepEqual([...found], [["tomas", "U1"], ["dana", "U3"]]);
});

// ------------------------------------------------------------------ Linear

test("Linear: sends the key without Bearer, creates an issue with ids, and reads issues back", async () => {
  const s = stub((c) => {
    const q: string = c.json.query;
    if (q.includes("issueCreate")) return { data: { issueCreate: { success: true, issue: { id: "i1", identifier: "KES-1" } } } };
    return {
      data: {
        project: {
          issues: {
            nodes: [{ id: "i1", identifier: "KES-1", title: "T", description: null, dueDate: "2027-01-15", state: { name: "Todo" }, assignee: null, labels: { nodes: [{ name: "synthetic" }] }, comments: { nodes: [{ id: "c1", body: "b" }] } }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    };
  });
  const linear = linearPort(s.http, "lin_api_t");
  const made = await linear.createIssue({ teamId: "t", projectId: "p", title: "T", description: "D", stateId: "s", assigneeId: null, dueDate: "2027-01-15", labelIds: ["l1"] });
  assert.deepEqual(made, { id: "i1", identifier: "KES-1" });
  assert.equal(s.calls[0]!.auth, "lin_api_t");
  assert.deepEqual(s.calls[0]!.json.variables.input, { teamId: "t", projectId: "p", title: "T", description: "D", stateId: "s", assigneeId: null, dueDate: "2027-01-15", labelIds: ["l1"] });

  const [issue] = await linear.issues("p");
  assert.deepEqual(issue, { id: "i1", identifier: "KES-1", title: "T", description: "", state: "Todo", dueDate: "2027-01-15", assigneeId: null, labels: ["synthetic"], comments: [{ id: "c1", body: "b" }] });
});

test("Linear: an update sends only the fields that changed, and null clears a field", async () => {
  const s = stub(() => ({ data: { issueUpdate: { success: true } } }));
  await linearPort(s.http, "lin_api_t").updateIssue("i1", { stateId: "s2", assigneeId: null });
  assert.deepEqual(s.calls[0]!.json.variables, { id: "i1", input: { stateId: "s2", assigneeId: null } });
});

test("Linear: a GraphQL error becomes a readable failure", async () => {
  const s = stub(() => ({ errors: [{ message: "Authentication required" }] }));
  await assert.rejects(linearPort(s.http, "bad").states("t"), /Linear: Authentication required/);
});

// ------------------------------------------------------------------ Notion

test("Notion: creates a page under the root with a title and typed blocks", async () => {
  const s = stub(() => ({ id: "new-page" }));
  const id = await notionPort(s.http, "ntn_t").createPage("0123456789abcdef0123456789abcdef", "Scope (synthetic)", [
    { type: "h2", text: "Dates" },
    { type: "todo", text: "Done?", checked: true },
  ]);
  assert.equal(id, "new-page");
  const c = s.calls[0]!;
  assert.equal(c.url, "https://api.notion.com/v1/pages");
  assert.equal(c.json.parent.page_id, "0123456789abcdef0123456789abcdef");
  assert.equal(c.json.properties.title.title[0].text.content, "Scope (synthetic)");
  assert.equal(c.json.children[0].type, "heading_2");
  assert.equal(c.json.children[1].to_do.checked, true);
});

test("Notion: reads blocks back into the fixture's shape and lists only live child pages", async () => {
  const s = stub((c) =>
    c.url.includes("/children")
      ? {
          has_more: false,
          results: [
            { type: "heading_2", heading_2: { rich_text: [{ plain_text: "Dates" }] } },
            { type: "to_do", to_do: { rich_text: [{ plain_text: "Item" }], checked: true } },
            { type: "child_page", id: "p1", child_page: { title: "Scope (synthetic)" } },
            { type: "child_page", id: "p2", archived: true, child_page: { title: "Old" } },
          ],
        }
      : {},
  );
  const n = notionPort(s.http, "ntn_t");
  const blocks = await n.blocks("page");
  assert.deepEqual(blocks.slice(0, 2), [{ type: "h2", text: "Dates" }, { type: "todo", text: "Item", checked: true }]);
  assert.deepEqual(await n.childPages("root"), [{ id: "p1", title: "Scope (synthetic)" }]);
});

test("Notion: replacing a page deletes the old blocks and appends the new ones", async () => {
  const s = stub((c) => (c.method === "GET" ? { has_more: false, results: [{ id: "b1", type: "paragraph", paragraph: { rich_text: [] } }, { id: "b2", type: "paragraph", paragraph: { rich_text: [] } }] } : {}));
  await notionPort(s.http, "ntn_t").replaceBlocks("page-1", [{ type: "p", text: "new" }]);
  assert.deepEqual(s.calls.map((c) => `${c.method} ${c.url.replace("https://api.notion.com/v1", "").split("?")[0]}`), ["GET /blocks/page1/children", "DELETE /blocks/b1", "DELETE /blocks/b2", "PATCH /blocks/page1/children"]);
});

test("Notion: a page that is not shared says how to share it", async () => {
  const s = stub(() => new Response(JSON.stringify({ message: "Could not find page" }), { status: 404 }));
  await assert.rejects(notionPort(s.http, "ntn_t").pageTitle("0123456789abcdef0123456789abcdef"), /Connections/);
});

test("Slack: posts with an avatar, waits the message's own pace unless fast, edits and reacts", async () => {
  const run = async (fast: boolean) => {
    const s = stub(() => ({ ok: true, ts: "1.1" }));
    const slack = slackPort(s.http, "xoxb-t", 1100, fast);
    await slack.post("C1", { text: "hi", author: "Dana (client, synthetic)", icon: ":briefcase:", waitMs: 4000 });
    await slack.update("C1", "1.1", "hi there");
    await slack.react("C1", "1.1", "+1");
    return s;
  };
  const normal = await run(false);
  assert.equal(normal.calls[0]!.form.get("icon_emoji"), ":briefcase:");
  assert.deepEqual(normal.calls.map(method), ["chat.postMessage", "chat.update", "reactions.add"]);
  assert.equal(normal.calls[1]!.form.get("text"), "hi there");
  assert.equal(normal.calls[2]!.form.get("name"), "+1");
  assert.deepEqual(normal.sleeps, [1100, 4000, 1100]);
  assert.deepEqual((await run(true)).sleeps, [1100, 1100], "fast mode skips the human-pace wait");
});

test("Slack: reads the reactions on a message, and an already-added reaction is not an error", async () => {
  const s = stub((c) =>
    method(c) === "reactions.add"
      ? { ok: false, error: "already_reacted" }
      : { ok: true, messages: [{ ts: "1", text: "x", bot_id: "B1", username: "u", subtype: "bot_message", reactions: [{ name: "+1", count: 1 }, { name: "eyes", count: 1 }] }] },
  );
  const slack = slackPort(s.http, "xoxb-t", 0);
  assert.deepEqual((await slack.messages("C1"))[0]!.reactions, ["+1", "eyes"]);
  await slack.react("C1", "1", "+1");
});

test("Slack: a post from a persona's own account is deleted with that persona's token", async () => {
  const s = stub((c) => {
    if (method(c) === "auth.test") return c.auth === "Bearer xoxp-dana" ? { ok: true, user_id: "UDANA" } : { ok: true, user_id: "URUTH" };
    if (method(c) === "chat.delete") return c.auth === "Bearer xoxb-t" ? { ok: false, error: "cant_delete_message" } : { ok: true };
    return { ok: true };
  });
  const port = slackPort(s.http, "xoxb-t", 0, false, ["xoxp-ruth", "xoxp-dana"]);
  await port.remove("C1", "5.0", "UDANA");
  await port.remove("C1", "6.0", "UDANA");
  const deletes = s.calls.filter((c) => method(c) === "chat.delete").map((c) => `${c.form.get("ts")} ${c.auth}`);
  assert.deepEqual(deletes, ["5.0 Bearer xoxb-t", "5.0 Bearer xoxp-dana", "6.0 Bearer xoxb-t", "6.0 Bearer xoxp-dana"]);
  assert.equal(s.calls.filter((c) => method(c) === "auth.test").length, 2, "each token is identified once");
});

test("Slack: with no token for the author, the delete fails with what to set", async () => {
  const s = stub((c) => (method(c) === "chat.delete" ? { ok: false, error: "cant_delete_message" } : { ok: true, user_id: "URUTH" }));
  await assert.rejects(slackPort(s.http, "xoxb-t", 0, false, ["xoxp-ruth"]).remove("C1", "5.0", "UDANA"), (e: Error) => e instanceof ServiceError && /SLACK_USER_TOKEN_<NAME>/.test(e.message) && /UDANA/.test(e.message));
});
