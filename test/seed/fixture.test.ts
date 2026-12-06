import assert from "node:assert/strict";
import { test } from "node:test";
import { KESTREL } from "../../fixtures/kestrel-lend.ts";

const fx = KESTREL;
const unique = (xs: string[]) => new Set(xs).size === xs.length;

test("every name that reset could touch says it is synthetic", () => {
  assert.match(fx.slackChannelName, /synthetic/);
  assert.match(fx.linear.projectName, /\(synthetic\)/);
  for (const p of fx.pages) assert.match(p.title, /\(synthetic\)/);
  assert.ok(fx.slackMessages.some((m) => m.as === "notice" && /synthetic/i.test(m.text)));
});

test("keys are unique and every reference resolves", () => {
  assert.ok(unique(fx.issues.map((i) => i.key)));
  assert.ok(unique(fx.pages.map((p) => p.key)));
  assert.ok(unique(fx.slackMessages.map((m) => m.key)));
  const personas = new Set(fx.personas.map((p) => p.key));
  for (const i of fx.issues) {
    if (i.owner) assert.ok(personas.has(i.owner), `${i.key} owner`);
    for (const l of i.labels) assert.ok(fx.linear.labels.includes(l), `${i.key} label ${l}`);
    if (i.due) assert.match(i.due, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(i.key, /^[a-z0-9-]+$/, "keys end up in descriptions as seed:<key>");
  }
  const seen = new Set<string>();
  for (const m of fx.slackMessages) {
    if (m.as !== "notice") assert.ok(personas.has(m.as), `${m.key} author`);
    if (m.thread) assert.ok(seen.has(m.thread), `${m.key} replies to a message posted before it`);
    seen.add(m.key);
  }
});

test("text fits Notion's 2000-character rich-text limit and Slack's message limit", () => {
  for (const p of fx.pages) for (const b of p.blocks) assert.ok(b.text.length < 2000);
  for (const m of fx.slackMessages) assert.ok(m.text.length < 3000);
});

test("the roster has the four roles the config requires", () => {
  const roles = new Set(fx.personas.map((p) => p.role));
  for (const r of ["client", "engineer", "lead", "incident_responder"]) assert.ok(roles.has(r as never), r);
});

// The start state each scenario in the build plan (section 8) depends on.

test("scenario 1: a review task for version A with a Friday date, and a scope page that says the same", () => {
  const review = fx.issues.find((i) => i.key === "review-friday")!;
  assert.equal(review.state, "in_progress");
  assert.equal(new Date(`${review.due}T00:00:00Z`).getUTCDay(), 5, "due date is a Friday");
  assert.match(review.body, /version A/);
  const scope = fx.pages.find((p) => p.key === "scope")!;
  assert.ok(scope.blocks.some((b) => /Version A/.test(b.text)));
  assert.ok(scope.blocks.some((b) => b.text.includes(review.due!)));
  assert.ok(scope.blocks.some((b) => /lead's confirmation/.test(b.text)), "rule 5 is visible in the source");
});

test("scenario 2: repository access is open and not already pending verification", () => {
  const access = fx.issues.find((i) => i.key === "repo-access")!;
  assert.equal(access.state, "todo");
  const item = fx.pages.find((p) => p.key === "kickoff")!.blocks.find((b) => /Repository access/.test(b.text))!;
  assert.equal(item.type, "todo");
  assert.equal(item.checked, false);
});

test("scenario 3: a question in the channel already has an answer in its thread", () => {
  const q = fx.slackMessages.find((m) => m.key === "solc-question")!;
  const answer = fx.slackMessages.find((m) => m.thread === q.key && m.as === "tomas");
  assert.ok(answer);
});

test("scenario 4: someone is named incident responder", () => {
  assert.ok(fx.personas.some((p) => p.role === "incident_responder"));
});

test("scenario 5: two open issues both match the same words", () => {
  const open = fx.issues.filter((i) => i.state !== "done" && /^Oracle adapter review/.test(i.title));
  assert.ok(open.length >= 2);
});

test("scenario 6: one commitment in the meeting notes names nobody", () => {
  const notes = fx.pages.find((p) => p.key === "meeting-0108")!;
  const at = notes.blocks.findIndex((b) => b.type === "h2" && b.text === "Commitments");
  const commitments = notes.blocks.slice(at + 1).filter((b) => b.type === "bullet");
  const names = fx.personas.map((p) => p.name);
  const unowned = commitments.filter((b) => !names.some((n) => b.text.includes(n)));
  assert.equal(unowned.length, 1, "exactly one commitment without an owner");
  assert.equal(commitments.length - unowned.length, 2, "the others do name an owner");
});

test("the fixture contains no real-looking secrets or addresses", () => {
  const all = JSON.stringify(fx);
  assert.doesNotMatch(all, /xox[bpa]-|lin_api_|sk-or-|secret_|@[a-z0-9-]+\.[a-z]{2,}/i);
});

// ---- the channel should read like a real week, without breaking the scenarios or verify-demo

const slack = fx.slackMessages;
const REACTIONS = new Set(["wave", "+1", "pray", "white_check_mark", "eyes", "tada"]);

test("the Slack backlog is a believable week: enough messages, several threads, mostly small talk", () => {
  assert.ok(slack.length >= 28, `only ${slack.length} messages`);
  assert.ok(slack.filter((m) => m.thread).length >= 8, "replies exist");
  assert.ok(new Set(slack.filter((m) => m.thread).map((m) => m.thread)).size >= 5, "at least five threads");
  assert.ok(slack.some((m) => m.editedFrom), "one message was edited");
  assert.ok(slack.some((m) => m.text.includes("```")), "one message has a code block");
  assert.ok(slack.filter((m) => m.reactions?.length).length >= 6, "reactions on several messages");
  const authors = new Set(slack.map((m) => m.as));
  for (const p of fx.personas) assert.ok(authors.has(p.key), `${p.name} speaks`);
});

test("every persona has an avatar and reactions use names Slack does not rename", () => {
  for (const p of fx.personas) assert.match(p.icon, /^:[a-z0-9_+-]+:$/, p.name);
  assert.equal(new Set(fx.personas.map((p) => p.icon)).size, fx.personas.length, "avatars differ");
  for (const m of slack) for (const r of m.reactions ?? []) assert.ok(REACTIONS.has(r), `${m.key}: ${r}`);
});

test("text survives a round trip through Slack: no links, angle brackets, ampersands or Unicode emoji", () => {
  for (const m of slack) {
    for (const t of [m.text, m.editedFrom ?? ""]) {
      assert.doesNotMatch(t, /https?:\/\/|www\.|[<>&]/, `${m.key} would be rewritten by Slack`);
      assert.doesNotMatch(t, /\p{Extended_Pictographic}/u, `${m.key}: use :shortcodes:`);
    }
    if (m.editedFrom) assert.notEqual(m.editedFrom, m.text);
  }
});

test("the backlog does not pre-empt scenario 2: nobody says repository access was granted", () => {
  for (const m of slack) assert.doesNotMatch(m.text, /granted/i, m.key);
  assert.ok(slack.some((m) => m.key === "repo-pending"), "access is shown as still pending");
});

test("the backlog agrees with the other sources on dates and people", () => {
  const welcome = slack.find((m) => m.key === "welcome")!.text;
  assert.match(welcome, /Friday 15 January/);
  const diagram = slack.find((m) => m.key === "diagram-date")!.text;
  assert.match(diagram, /Tuesday/);
  const notes = fx.pages.find((p) => p.key === "meeting-0108")!.blocks.map((b) => b.text).join(" ");
  assert.match(notes, /architecture diagram by 2027-01-12/, "Tuesday 12 January");
  assert.equal(new Date("2027-01-12T00:00:00Z").getUTCDay(), 2);
});
