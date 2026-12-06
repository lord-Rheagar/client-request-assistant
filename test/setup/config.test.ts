import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseConfig } from "../../src/config/config.ts";
import { checkEnv } from "../../src/config/env.ts";
import { isFailure } from "../../src/config/types.ts";
import { formatReport } from "../../src/setup/report.ts";

const GOOD = `
engagements:
  - name: Synthetic test engagement
    slack_channel_id: C0SYNTH001
    pm_slack_user_id: U0SYNTHPM1
    linear:
      team_key: KES
      states: { pending_verification: "Pending verification", needs_lead: "Needs lead decision" }
    notion:
      page_ids: ["0123456789abcdef0123456789abcdef"]
    roster:
      - { name: Dana, role: client, slack: U0SYNTHCL1 }
      - { name: Tomas, role: engineer, slack: U0SYNTHEN1, linear: "linear-user-1" }
      - { name: Ruth, role: lead, slack: U0SYNTHLD1, linear: "linear-user-2" }
      - { name: Sam, role: incident_responder, slack: U0SYNTHIR1 }
automation: [link_reply_to_task]
`;

const problems = (text: string) => parseConfig(text).findings.filter(isFailure);

test("a complete config passes with no failures", () => {
  const r = parseConfig(GOOD);
  assert.equal(r.findings.filter(isFailure).length, 0);
  assert.ok(r.config);
  assert.equal(r.config.follow_up_reminder_hour, 9);
});

test("config.example.yaml is rejected until its placeholders are replaced", () => {
  const text = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
  const items = problems(text).map((f) => f.item);
  assert.ok(items.includes("engagements[0].slack_channel_id"));
  assert.ok(items.includes("engagements[0].pm_slack_user_id"));
  assert.ok(items.includes("engagements[0].notion.page_ids[0]"));
  assert.ok(items.includes("engagements[0].roster[0].slack"));
});

test("invalid YAML gives one clear finding", () => {
  const f = problems("engagements: [unclosed");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /Not valid YAML/);
});

test("a missing roster role is named", () => {
  const f = problems(GOOD.replace(/ {6}- \{ name: Sam.*\n/, ""));
  assert.ok(f.some((x) => /no incident_responder/.test(x.message)));
});

test("a channel name instead of an ID is rejected", () => {
  const f = problems(GOOD.replace("C0SYNTH001", "kestrel-lend"));
  assert.ok(f.some((x) => x.item === "engagements[0].slack_channel_id" && /not a valid/.test(x.message)));
});

test("rule 3: client-visible actions cannot be automated", () => {
  const f = problems(GOOD.replace("[link_reply_to_task]", "[reply_to_client, ask_client]"));
  assert.equal(f.filter((x) => x.item === "automation").length, 2);
});

test("an unknown action name is rejected", () => {
  assert.ok(problems(GOOD.replace("link_reply_to_task", "delete_everything")).length > 0);
});

test("the same channel in two engagements is rejected", () => {
  const second = GOOD.split("engagements:\n")[1]!;
  const twice = `engagements:\n${second.split("automation:")[0]}${second.split("automation:")[0]}automation: []`;
  assert.ok(problems(twice).some((x) => /more than one engagement/.test(x.message)));
});

test("environment: every missing variable is listed, not just the first", () => {
  const { findings } = checkEnv({});
  const missing = findings.filter((f) => f.status === "missing").map((f) => f.item);
  assert.deepEqual(missing.sort(), [
    "LINEAR_API_KEY",
    "NOTION_TOKEN",
    "OPENROUTER_API_KEY",
    "OPENROUTER_MODEL",
    "SLACK_APP_TOKEN",
    "SLACK_BOT_TOKEN",
  ]);
  assert.ok(findings.every((f) => f.status !== "missing" || f.fix));
});

test("environment: a Slack token with the wrong prefix is invalid and not passed on", () => {
  const { findings, env } = checkEnv({ SLACK_BOT_TOKEN: "xapp-oops" });
  assert.ok(findings.some((f) => f.item === "SLACK_BOT_TOKEN" && f.status === "invalid"));
  assert.equal(env.SLACK_BOT_TOKEN, undefined);
});

test("environment: defaults apply and secrets never appear in the report", () => {
  const secret = "xoxb-super-secret-value";
  const { findings, env } = checkEnv({ SLACK_BOT_TOKEN: secret });
  assert.equal(env.CONFIG_PATH, "config.yaml");
  assert.ok(!formatReport(findings).includes(secret));
});

test("report: failures carry their fix and set the summary", () => {
  const text = formatReport(checkEnv({}).findings);
  assert.match(text, /MISSING OPENROUTER_API_KEY/);
  assert.match(text, /-> Add OPENROUTER_API_KEY=/);
  assert.match(text, /6 problem\(s\) to fix/);
});

test("a misspelled key is rejected, not silently dropped", () => {
  assert.ok(problems(GOOD.replace("automation:", "automaton:")).length > 0);
});

test("the PM cannot share a Slack ID with the client", () => {
  const f = problems(GOOD.replace("U0SYNTHPM1", "U0SYNTHCL1"));
  assert.ok(f.some((x) => x.item === "engagements[0].pm_slack_user_id" && /client/.test(x.message)));
});

test("an empty lead_confirmation_required warns", () => {
  const w = parseConfig(GOOD).findings.find((x) => x.item.endsWith("lead_confirmation_required"));
  assert.equal(w?.status, "warning");
});
