import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { KESTREL } from "../../fixtures/kestrel-lend.ts";
import { loadDotEnv } from "../config/env.ts";
import { type Http, realHttp } from "./http.ts";
import { linearPort } from "./linear.ts";
import { notionPort } from "./notion.ts";
import { slackPort } from "./slack.ts";
import type { Fixture, Ports } from "./types.ts";
import { type DemoInputs, SafetyError, diffSnapshots, expectedSnapshot, isClean, prepare, renderConfig, reset, seed, takeSnapshot } from "./workspace.ts";

export type Mode = "seed" | "reset" | "verify";

export interface SeedEnv extends DemoInputs {
  SLACK_BOT_TOKEN: string;
  LINEAR_API_KEY: string;
  NOTION_TOKEN: string;
}

const NEEDED: { name: keyof SeedEnv; where: string }[] = [
  { name: "SLACK_BOT_TOKEN", where: "your Slack app > OAuth & Permissions (starts with xoxb-)" },
  { name: "LINEAR_API_KEY", where: "Linear > Settings > Account > Security & access" },
  { name: "NOTION_TOKEN", where: "https://www.notion.so/profile/integrations" },
];

/** Reads the seed's variables. Returns every problem at once, so one run fixes them all. */
export function readSeedEnv(source: NodeJS.ProcessEnv): { env: SeedEnv } | { problems: string[] } {
  const problems: string[] = [];
  const get = (n: string) => source[n]?.trim() ?? "";
  for (const n of NEEDED) if (!get(n.name)) problems.push(`${n.name} is not set. Get it from ${n.where}.`);

  const root = get("SEED_NOTION_ROOT_PAGE_ID").replace(/-/g, "");
  if (!root) problems.push("SEED_NOTION_ROOT_PAGE_ID is not set. Make an empty Notion page with \"synthetic\" in its title, share it with your integration, and paste the 32-character ID at the end of its URL.");
  else if (!/^[0-9a-f]{32}$/i.test(root)) problems.push(`SEED_NOTION_ROOT_PAGE_ID "${get("SEED_NOTION_ROOT_PAGE_ID")}" is not a Notion page ID (32 hex characters, the end of the page URL).`);

  const pm = get("SEED_SLACK_PM_USER_ID");
  if (!pm) problems.push("SEED_SLACK_PM_USER_ID is not set. In Slack: your profile > ... > Copy member ID.");
  else if (!/^[UW][A-Z0-9]{8,}$/.test(pm)) problems.push(`SEED_SLACK_PM_USER_ID "${pm}" is not a Slack member ID (starts with U or W).`);

  const teamKey = get("SEED_LINEAR_TEAM_KEY");
  if (teamKey && !/^[A-Za-z0-9]{1,7}$/.test(teamKey)) problems.push(`SEED_LINEAR_TEAM_KEY "${teamKey}" is not a Linear team key (letters and digits, the prefix on issue IDs such as TIC-31).`);

  if (problems.length > 0) return { problems };
  return {
    env: {
      SLACK_BOT_TOKEN: get("SLACK_BOT_TOKEN"),
      LINEAR_API_KEY: get("LINEAR_API_KEY"),
      NOTION_TOKEN: get("NOTION_TOKEN"),
      notionRootPageId: root,
      pmSlackUserId: pm,
      ...(teamKey && { linearTeamKey: teamKey.toUpperCase() }),
    },
  };
}

/** The personas' own Slack tokens (SLACK_USER_TOKEN_DANA and so on), so reset can delete what demo-say posted with them. */
export const personaUserTokens = (source: NodeJS.ProcessEnv): string[] =>
  Object.entries(source)
    .filter(([k, v]) => k.startsWith("SLACK_USER_TOKEN_") && v?.trim().startsWith("xoxp-"))
    .map(([, v]) => v!.trim());

export function realPorts(env: SeedEnv, http: Http = realHttp, fast = false, userTokens: readonly string[] = personaUserTokens(process.env)): Ports {
  return { slack: slackPort(http, env.SLACK_BOT_TOKEN, undefined, fast, userTokens), linear: linearPort(http, env.LINEAR_API_KEY), notion: notionPort(http, env.NOTION_TOKEN) };
}

export const CONFIG_OUT = "data/demo-config.yaml";

/**
 * Runs one of the three commands. Returns the exit code: 0 on success, 1 on any problem.
 * `ports` and `out` are parameters so tests can run it without a network.
 */
export async function runDemo(mode: Mode, env: SeedEnv, ports: Ports, out: (line: string) => void = console.log, fx: Fixture = KESTREL, configPath: string | null = CONFIG_OUT): Promise<number> {
  try {
    const r = await prepare(ports, fx, env, out);
    if (mode === "seed") await seed(ports, fx, r, out);
    if (mode === "reset") await reset(ports, fx, r, out);

    const diff = diffSnapshots(expectedSnapshot(fx, r), await takeSnapshot(ports, fx, r));
    if (isClean(diff)) out("\nVerified: Slack, Linear and Notion match the fixture.");
    else {
      out("\nThe workspaces differ from the fixture:");
      for (const l of diff.missing) out(`  missing:    ${l}`);
      for (const l of diff.unexpected) out(`  unexpected: ${l}`);
      if (mode === "verify") out("Run `npm run reset-demo` to restore the start state.");
    }

    if (mode !== "verify" && configPath) {
      const { yaml, notes } = renderConfig(fx, r);
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, yaml);
      out(`\nWrote ${configPath}. Copy it to config.yaml, then run npm run check-setup.`);
      for (const n of notes) out(`  note: ${n}`);
    }
    return isClean(diff) ? 0 : 1;
  } catch (e) {
    if (e instanceof SafetyError) out(`\nRefused: ${e.message}`);
    else out(`\nFailed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** The entry point behind the three npm scripts. */
export async function main(mode: Mode): Promise<void> {
  const dotenv = loadDotEnv();
  if (dotenv) console.log(`note: ${dotenv.message}`);
  const read = readSeedEnv(process.env);
  if ("problems" in read) {
    console.log("Cannot start:");
    for (const p of read.problems) console.log(`  - ${p}`);
    console.log("\nSee docs/synthetic-workspaces.md for the full setup.");
    process.exit(1);
  }
  process.exit(await runDemo(mode, read.env, realPorts(read.env, realHttp, process.env.SEED_PACE === "fast")));
}
