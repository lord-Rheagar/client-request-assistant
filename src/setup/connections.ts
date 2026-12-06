import type { Config } from "../config/config.ts";
import type { Env } from "../config/env.ts";
import { type Finding, ok } from "../config/types.ts";

export type FetchFn = typeof fetch;

const TIMEOUT_MS = 10_000;

interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- third-party JSON, checked field by field below
}

async function call(f: FetchFn, url: string, init: RequestInit = {}): Promise<Reply> {
  const res = await f(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body: leave null */
  }
  return { status: res.status, body };
}

const failed = (area: string, item: string, message: string, fix?: string): Finding => ({
  area,
  item,
  status: "failed",
  message,
  fix,
});

const skipped = (area: string, item: string, why: string): Finding => ({
  area,
  item,
  status: "skipped",
  message: why,
});

/** Turns a thrown network error into one finding, so one bad service never hides the others. */
async function guard(area: string, item: string, run: () => Promise<Finding[]>): Promise<Finding[]> {
  try {
    return await run();
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    const why = name === "TimeoutError" ? `no answer within ${TIMEOUT_MS / 1000} s` : e instanceof Error ? e.message : String(e);
    return [failed(area, item, `Could not reach the service (${why}).`, "Check your network connection and try again.")];
  }
}

// ---------------------------------------------------------------- OpenRouter

export async function checkOpenRouter(f: FetchFn, env: Partial<Env>): Promise<Finding[]> {
  const area = "OpenRouter";
  if (!env.OPENROUTER_API_KEY) return [skipped(area, "key", "OPENROUTER_API_KEY is not usable yet.")];
  return guard(area, "key", async () => {
    const out: Finding[] = [];
    const key = await call(f, "https://openrouter.ai/api/v1/auth/key", {
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
    });
    if (key.status === 401 || key.status === 403) {
      return [failed(area, "key", "OpenRouter rejected the API key.", "Create a new key at https://openrouter.ai/settings/keys.")];
    }
    if (key.status !== 200) return [failed(area, "key", `Unexpected answer from OpenRouter (HTTP ${key.status}).`)];
    out.push(ok(area, "key", "accepted"));

    if (!env.OPENROUTER_MODEL) {
      out.push(skipped(area, "model", "OPENROUTER_MODEL is not set."));
      return out;
    }
    const models = await call(f, "https://openrouter.ai/api/v1/models");
    const list: any[] | undefined = models.body?.data;
    if (models.status !== 200 || !Array.isArray(list)) {
      out.push(failed(area, "model", `Could not read the model list (HTTP ${models.status}).`));
      return out;
    }
    const model = list.find((m) => m?.id === env.OPENROUTER_MODEL);
    if (!model) {
      out.push(failed(area, "model", `"${env.OPENROUTER_MODEL}" is not an OpenRouter model id.`, "Copy an id from https://openrouter.ai/models?supported_parameters=tools."));
    } else if (!(model.supported_parameters ?? []).includes("tools")) {
      out.push(failed(area, "model", `"${env.OPENROUTER_MODEL}" does not support tool calling.`, "Pick a model from https://openrouter.ai/models?supported_parameters=tools."));
    } else {
      out.push(ok(area, "model", `${env.OPENROUTER_MODEL} supports tool calling`));
    }
    return out;
  });
}

// --------------------------------------------------------------------- Slack

async function slackCall(f: FetchFn, method: string, token: string, params: Record<string, string> = {}): Promise<Reply> {
  return call(f, `https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
}

function slackProblem(area: string, item: string, body: any, what: string): Finding {
  const code: string = body?.error ?? "unknown_error";
  if (code === "missing_scope") {
    return failed(area, item, `${what}: the bot is missing the scope "${body?.needed ?? "?"}".`, "Add the scope under OAuth & Permissions, then reinstall the app.");
  }
  if (code === "invalid_auth" || code === "not_authed" || code === "token_revoked") {
    return failed(area, item, `${what}: Slack rejected the token (${code}).`, "Copy a fresh token from your Slack app settings.");
  }
  return failed(area, item, `${what}: Slack answered "${code}".`);
}

export async function checkSlack(f: FetchFn, env: Partial<Env>, config: Config | null): Promise<Finding[]> {
  const area = "Slack";
  const out: Finding[] = [];

  out.push(
    ...(await guard(area, "app token", async () => {
      if (!env.SLACK_APP_TOKEN) return [skipped(area, "app token", "SLACK_APP_TOKEN is not usable yet.")];
      const r = await slackCall(f, "apps.connections.open", env.SLACK_APP_TOKEN);
      if (r.body?.ok) return [ok(area, "app token", "Socket Mode connection can be opened")];
      if (r.body?.error === "invalid_auth") {
        return [failed(area, "app token", "Slack rejected the app-level token.", "Create one with scope connections:write under Basic Information, and turn Socket Mode on.")];
      }
      return [slackProblem(area, "app token", r.body, "App-level token")];
    })),
  );

  if (!env.SLACK_BOT_TOKEN) {
    out.push(skipped(area, "bot token", "SLACK_BOT_TOKEN is not usable yet."));
    return out;
  }
  const token = env.SLACK_BOT_TOKEN;

  const auth = await guard(area, "bot token", async () => {
    const r = await slackCall(f, "auth.test", token);
    if (!r.body?.ok) return [slackProblem(area, "bot token", r.body, "Bot token")];
    return [ok(area, "bot token", `workspace "${r.body.team}", bot "${r.body.user}"`)];
  });
  out.push(...auth);
  if (auth.some((x) => x.status !== "ok")) return out;
  if (!config) {
    out.push(skipped(area, "channels and people", "Fix the config file first."));
    return out;
  }

  for (const [i, e] of config.engagements.entries()) {
    const label = `engagements[${i}]`;
    out.push(
      ...(await guard(area, `${label} channel`, async () => {
        const r = await slackCall(f, "conversations.info", token, { channel: e.slack_channel_id });
        if (!r.body?.ok) {
          if (r.body?.error === "channel_not_found") {
            return [failed(area, `${label} channel`, `Slack cannot find ${e.slack_channel_id}, or the bot cannot see it.`, "Check the ID, and invite the bot to the channel with /invite @YourApp.")];
          }
          return [slackProblem(area, `${label} channel`, r.body, "Channel lookup")];
        }
        if (r.body.channel?.is_member === false) {
          return [failed(area, `${label} channel`, `The bot is not a member of #${r.body.channel.name}.`, "Run /invite @YourApp in that channel.")];
        }
        return [ok(area, `${label} channel`, `#${r.body.channel?.name} (bot is a member)`)];
      })),
    );

    const people = new Map<string, string>([[e.pm_slack_user_id, "PM"]]);
    for (const p of e.roster) if (p.slack) people.set(p.slack, p.name);
    for (const [id, who] of people) {
      out.push(
        ...(await guard(area, `${label} user ${who}`, async () => {
          const r = await slackCall(f, "users.info", token, { user: id });
          if (r.body?.ok) return [ok(area, `${label} user ${who}`, "found")];
          if (r.body?.error === "user_not_found") {
            return [failed(area, `${label} user ${who}`, `Slack has no user ${id}.`, "Copy the member ID from the person's Slack profile.")];
          }
          return [slackProblem(area, `${label} user ${who}`, r.body, "User lookup")];
        })),
      );
    }
  }
  return out;
}

// -------------------------------------------------------------------- Linear

async function linear(f: FetchFn, key: string, query: string, variables: Record<string, unknown> = {}): Promise<Reply> {
  return call(f, "https://api.linear.app/graphql", {
    method: "POST",
    // Personal API keys are sent as-is, without "Bearer".
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
}

export async function checkLinear(f: FetchFn, env: Partial<Env>, config: Config | null): Promise<Finding[]> {
  const area = "Linear";
  if (!env.LINEAR_API_KEY) return [skipped(area, "key", "LINEAR_API_KEY is not usable yet.")];
  const key = env.LINEAR_API_KEY;

  return guard(area, "key", async () => {
    const out: Finding[] = [];
    const who = await linear(f, key, "query { viewer { name } }");
    if (who.status === 401 || who.status === 400 || !who.body?.data?.viewer) {
      return [failed(area, "key", "Linear rejected the API key.", "Create a personal API key under Settings > Account > Security & access.")];
    }
    out.push(ok(area, "key", `signed in as ${who.body.data.viewer.name}`));
    if (!config) {
      out.push(skipped(area, "teams and projects", "Fix the config file first."));
      return out;
    }

    for (const [i, e] of config.engagements.entries()) {
      const label = `engagements[${i}]`;
      const t = await linear(
        f,
        key,
        "query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { key states { nodes { name } } } } }",
        { key: e.linear.team_key },
      );
      const team = t.body?.data?.teams?.nodes?.[0];
      if (!team) {
        out.push(failed(area, `${label} team`, `No Linear team with key "${e.linear.team_key}" is visible to this API key.`, "Check team_key (the short prefix on issue IDs, such as KES-12)."));
      } else {
        out.push(ok(area, `${label} team`, e.linear.team_key));
        const names: string[] = (team.states?.nodes ?? []).map((s: { name: string }) => s.name);
        for (const [field, name] of Object.entries(e.linear.states)) {
          out.push(
            names.includes(name)
              ? ok(area, `${label} state ${field}`, `"${name}" exists`)
              : failed(area, `${label} state ${field}`, `Team ${e.linear.team_key} has no workflow state named "${name}".`, `Create it in Linear (Team settings > Workflow), or change the name in config. Existing: ${names.join(", ") || "none"}.`),
          );
        }
      }
      if (e.linear.project_id) {
        const p = await linear(f, key, "query($id: String!) { project(id: $id) { name } }", { id: e.linear.project_id });
        out.push(
          p.body?.data?.project
            ? ok(area, `${label} project`, p.body.data.project.name)
            : failed(area, `${label} project`, `Linear cannot find project ${e.linear.project_id}.`, "Check project_id, or remove the line to cover the whole team."),
        );
      }
    }
    return out;
  });
}

// -------------------------------------------------------------------- Notion

export async function checkNotion(f: FetchFn, env: Partial<Env>, config: Config | null): Promise<Finding[]> {
  const area = "Notion";
  if (!env.NOTION_TOKEN) return [skipped(area, "token", "NOTION_TOKEN is not usable yet.")];
  const headers = { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2022-06-28" };

  return guard(area, "token", async () => {
    const out: Finding[] = [];
    const me = await call(f, "https://api.notion.com/v1/users/me", { headers });
    if (me.status === 401) {
      return [failed(area, "token", "Notion rejected the integration token.", "Copy the secret from https://www.notion.so/profile/integrations.")];
    }
    if (me.status !== 200) return [failed(area, "token", `Unexpected answer from Notion (HTTP ${me.status}).`)];
    out.push(ok(area, "token", `integration "${me.body?.name ?? "unnamed"}"`));
    if (!config) {
      out.push(skipped(area, "pages", "Fix the config file first."));
      return out;
    }

    for (const [i, e] of config.engagements.entries()) {
      for (const id of e.notion.page_ids) {
        const item = `engagements[${i}] page ${id.slice(0, 8)}`;
        const p = await call(f, `https://api.notion.com/v1/pages/${id.replace(/-/g, "")}`, { headers });
        if (p.status === 200) out.push(ok(area, item, "readable"));
        else if (p.status === 404) {
          out.push(failed(area, item, "Page not found, or not shared with the integration.", "Open the page in Notion > ... > Connections > add your integration."));
        } else out.push(failed(area, item, `Unexpected answer from Notion (HTTP ${p.status}).`));
      }
    }
    return out;
  });
}

/** Runs all four services in parallel. Each one reports for itself. */
export async function checkConnections(f: FetchFn, env: Partial<Env>, config: Config | null): Promise<Finding[]> {
  const parts = await Promise.all([
    checkOpenRouter(f, env),
    checkSlack(f, env, config),
    checkLinear(f, env, config),
    checkNotion(f, env, config),
  ]);
  return parts.flat();
}
