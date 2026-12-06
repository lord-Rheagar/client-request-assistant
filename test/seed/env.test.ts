import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { readFileSync } from "node:fs";
import { readSeedEnv } from "../../src/seed/run.ts";

const GOOD = {
  SLACK_BOT_TOKEN: "xoxb-1",
  LINEAR_API_KEY: "lin_api_1",
  NOTION_TOKEN: "ntn_1",
  SEED_NOTION_ROOT_PAGE_ID: "01234567-89ab-cdef-0123-456789abcdef",
  SEED_SLACK_PM_USER_ID: "U0PM000001",
};

test("an empty environment lists every missing variable at once", () => {
  const r = readSeedEnv({});
  assert.ok("problems" in r);
  assert.equal(r.problems.length, 5);
});

test("a complete environment is accepted and the Notion ID loses its dashes", () => {
  const r = readSeedEnv(GOOD);
  assert.ok("env" in r);
  assert.equal(r.env.notionRootPageId, "0123456789abcdef0123456789abcdef");
});

test("a Notion URL or a channel ID pasted by mistake is caught", () => {
  const r = readSeedEnv({ ...GOOD, SEED_NOTION_ROOT_PAGE_ID: "https://notion.so/Kestrel-0123", SEED_SLACK_PM_USER_ID: "C0123456789" });
  assert.ok("problems" in r);
  assert.equal(r.problems.length, 2);
});

test("slack-manifest.yaml parses and has what the seed and the plan need", () => {
  const m = parse(readFileSync("slack-manifest.yaml", "utf8"));
  const scopes: string[] = m.oauth_config.scopes.bot;
  for (const s of ["channels:manage", "channels:join", "chat:write.customize", "channels:history", "groups:read", "groups:history", "users:read"]) assert.ok(scopes.includes(s), s);
  assert.equal(m.settings.socket_mode_enabled, true);
  assert.deepEqual(m.settings.event_subscriptions.bot_events.sort(), ["message.channels", "message.groups", "message.im"]);
});

test("the Linear team key is optional, upper-cased, and checked for shape", () => {
  const plain = readSeedEnv(GOOD);
  assert.ok("env" in plain && plain.env.linearTeamKey === undefined);
  const set = readSeedEnv({ ...GOOD, SEED_LINEAR_TEAM_KEY: "tic" });
  assert.ok("env" in set && set.env.linearTeamKey === "TIC");
  assert.ok("problems" in readSeedEnv({ ...GOOD, SEED_LINEAR_TEAM_KEY: "not a key" }));
});
