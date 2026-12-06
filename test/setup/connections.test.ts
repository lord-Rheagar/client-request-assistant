import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../../src/config/config.ts";
import type { Env } from "../../src/config/env.ts";
import { isFailure } from "../../src/config/types.ts";
import { type FetchFn, checkConnections, checkOpenRouter } from "../../src/setup/connections.ts";

const CONFIG = parseConfig(`
engagements:
  - name: Synthetic
    slack_channel_id: C0SYNTH001
    pm_slack_user_id: U0SYNTHPM1
    linear:
      team_key: KES
      states: { pending_verification: "Pending verification", needs_lead: "Needs lead decision" }
    notion: { page_ids: ["0123456789abcdef0123456789abcdef"] }
    roster:
      - { name: Dana, role: client, slack: U0SYNTHCL1 }
      - { name: Tomas, role: engineer, slack: U0SYNTHEN1, linear: "l1" }
      - { name: Ruth, role: lead, slack: U0SYNTHLD1, linear: "l2" }
      - { name: Sam, role: incident_responder, slack: U0SYNTHIR1 }
`).config!;

const ENV: Partial<Env> = {
  OPENROUTER_API_KEY: "sk-or-test",
  OPENROUTER_MODEL: "vendor/tool-model",
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_APP_TOKEN: "xapp-test",
  LINEAR_API_KEY: "lin_api_test",
  NOTION_TOKEN: "ntn_test",
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake of all four services. Each test overrides the part it cares about. */
function fakeFetch(over: Partial<Record<string, (init?: RequestInit) => Response>> = {}): FetchFn {
  const routes: Record<string, (init?: RequestInit) => Response> = {
    "openrouter.ai/api/v1/auth/key": () => json({ data: {} }),
    "openrouter.ai/api/v1/models": () => json({ data: [{ id: "vendor/tool-model", supported_parameters: ["tools"] }] }),
    "slack.com/api/apps.connections.open": () => json({ ok: true }),
    "slack.com/api/auth.test": () => json({ ok: true, team: "Throwaway", user: "assistant" }),
    "slack.com/api/conversations.info": () => json({ ok: true, channel: { name: "kestrel", is_member: true } }),
    "slack.com/api/users.info": () => json({ ok: true }),
    "api.linear.app/graphql": (init) => {
      const q = String(JSON.parse(String(init?.body)).query);
      if (q.includes("viewer")) return json({ data: { viewer: { name: "Tester" } } });
      return json({ data: { teams: { nodes: [{ key: "KES", states: { nodes: [{ name: "Pending verification" }, { name: "Needs lead decision" }] } }] } } });
    },
    "api.notion.com/v1/users/me": () => json({ name: "Assistant" }),
    "api.notion.com/v1/pages/0123456789abcdef0123456789abcdef": () => json({ id: "x" }),
    ...over,
  };
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const key = String(url).replace(/^https:\/\//, "");
    const handler = routes[key];
    assert.ok(handler, `unexpected request to ${key}`);
    return handler(init);
  }) as FetchFn;
}

test("all services healthy: no failures", async () => {
  const findings = await checkConnections(fakeFetch(), ENV, CONFIG);
  assert.deepEqual(findings.filter(isFailure), []);
  assert.ok(findings.some((f) => f.area === "Notion" && f.status === "ok"));
});

test("a model without tool support is reported", async () => {
  const f = fakeFetch({ "openrouter.ai/api/v1/models": () => json({ data: [{ id: "vendor/tool-model", supported_parameters: ["temperature"] }] }) });
  const findings = await checkOpenRouter(f, ENV);
  assert.ok(findings.some((x) => x.item === "model" && x.status === "failed" && /tool calling/.test(x.message)));
});

test("a rejected OpenRouter key stops before the model check", async () => {
  const f = fakeFetch({ "openrouter.ai/api/v1/auth/key": () => json({}, 401) });
  const findings = await checkOpenRouter(f, ENV);
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /rejected/);
});

test("bot not in the channel says how to invite it", async () => {
  const f = fakeFetch({ "slack.com/api/conversations.info": () => json({ ok: true, channel: { name: "kestrel", is_member: false } }) });
  const findings = await checkConnections(f, ENV, CONFIG);
  const hit = findings.find((x) => x.item.endsWith("channel") && x.status === "failed");
  assert.match(hit?.fix ?? "", /\/invite/);
});

test("missing Slack scope names the scope", async () => {
  const f = fakeFetch({ "slack.com/api/conversations.info": () => json({ ok: false, error: "missing_scope", needed: "groups:read" }) });
  const findings = await checkConnections(f, ENV, CONFIG);
  assert.ok(findings.some((x) => /groups:read/.test(x.message)));
});

test("a missing Linear workflow state is named with the existing ones", async () => {
  const f = fakeFetch({
    "api.linear.app/graphql": (init) =>
      String(JSON.parse(String(init?.body)).query).includes("viewer")
        ? json({ data: { viewer: { name: "Tester" } } })
        : json({ data: { teams: { nodes: [{ key: "KES", states: { nodes: [{ name: "Pending verification" }] } }] } } }),
  });
  const findings = await checkConnections(f, ENV, CONFIG);
  const hit = findings.find((x) => x.status === "failed" && /Needs lead decision/.test(x.message));
  assert.match(hit?.fix ?? "", /Existing: Pending verification/);
});

test("a Notion page not shared with the integration explains how to share it", async () => {
  const f = fakeFetch({ "api.notion.com/v1/pages/0123456789abcdef0123456789abcdef": () => json({}, 404) });
  const findings = await checkConnections(f, ENV, CONFIG);
  const hit = findings.find((x) => x.area === "Notion" && x.status === "failed");
  assert.match(hit?.fix ?? "", /Connections/);
});

test("a network error in one service does not hide the others", async () => {
  const f = fakeFetch({
    "api.notion.com/v1/users/me": () => {
      throw new TypeError("fetch failed");
    },
  });
  const findings = await checkConnections(f, ENV, CONFIG);
  assert.ok(findings.some((x) => x.area === "Notion" && x.status === "failed" && /Could not reach/.test(x.message)));
  assert.ok(findings.some((x) => x.area === "Slack" && x.status === "ok"));
});

test("with no usable credentials, every service is skipped and no request is made", async () => {
  const f = (async () => assert.fail("no request expected")) as unknown as FetchFn;
  const findings = await checkConnections(f, {}, null);
  assert.ok(findings.length > 0 && findings.every((x) => x.status === "skipped"));
});
