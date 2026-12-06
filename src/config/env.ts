import { existsSync } from "node:fs";
import { type Finding, ok } from "./types.ts";

export interface Env {
  OPENROUTER_API_KEY: string;
  OPENROUTER_MODEL: string;
  OPENROUTER_REFERER?: string;
  OPENROUTER_TITLE?: string;
  SLACK_BOT_TOKEN: string;
  SLACK_APP_TOKEN: string;
  LINEAR_API_KEY: string;
  NOTION_TOKEN: string;
  CONFIG_PATH: string;
  DATABASE_PATH: string;
}

interface VarSpec {
  name: keyof Env;
  required: boolean;
  what: string;
  where: string;
  /** Accepted starting strings. Mismatch is an error when `strict`, otherwise a warning. */
  prefixes?: string[];
  strict?: boolean;
  defaultValue?: string;
}

export const ENV_SPEC: VarSpec[] = [
  {
    name: "OPENROUTER_API_KEY",
    required: true,
    what: "OpenRouter API key",
    where: "https://openrouter.ai/settings/keys",
    prefixes: ["sk-or-"],
  },
  {
    name: "OPENROUTER_MODEL",
    required: true,
    what: "OpenRouter model id (must support tool calling)",
    where: "https://openrouter.ai/models?supported_parameters=tools",
  },
  {
    name: "SLACK_BOT_TOKEN",
    required: true,
    what: "Slack bot token",
    where: "your Slack app > OAuth & Permissions",
    prefixes: ["xoxb-"],
    strict: true,
  },
  {
    name: "SLACK_APP_TOKEN",
    required: true,
    what: "Slack app-level token (scope connections:write)",
    where: "your Slack app > Basic Information > App-Level Tokens",
    prefixes: ["xapp-"],
    strict: true,
  },
  {
    name: "LINEAR_API_KEY",
    required: true,
    what: "Linear personal API key",
    where: "Linear > Settings > Account > Security & access",
    prefixes: ["lin_api_"],
  },
  {
    name: "NOTION_TOKEN",
    required: true,
    what: "Notion internal integration secret",
    where: "https://www.notion.so/profile/integrations",
    prefixes: ["secret_", "ntn_"],
  },
  { name: "OPENROUTER_REFERER", required: false, what: "app URL shown in OpenRouter", where: "optional" },
  { name: "OPENROUTER_TITLE", required: false, what: "app name shown in OpenRouter", where: "optional" },
  { name: "CONFIG_PATH", required: false, what: "path to the config file", where: "optional", defaultValue: "config.yaml" },
  {
    name: "DATABASE_PATH",
    required: false,
    what: "path to the SQLite file",
    where: "optional",
    defaultValue: "data/assistant.db",
  },
];

/**
 * Checks each variable on its own so the report names every problem, not just the first.
 * Returns the values that passed; later checks use only what is valid.
 */
export function checkEnv(source: NodeJS.ProcessEnv): { findings: Finding[]; env: Partial<Env> } {
  const findings: Finding[] = [];
  const env: Partial<Env> = {};

  for (const spec of ENV_SPEC) {
    const raw = source[spec.name]?.trim();
    const value = raw ? raw : spec.defaultValue;

    if (!value) {
      if (spec.required) {
        findings.push({
          area: "Environment",
          item: spec.name,
          status: "missing",
          message: `${spec.what} is not set.`,
          fix: `Add ${spec.name}=... to .env. Get it from ${spec.where}.`,
        });
      }
      continue;
    }

    if (spec.prefixes && !spec.prefixes.some((p) => value.startsWith(p))) {
      const expected = spec.prefixes.map((p) => `"${p}"`).join(" or ");
      findings.push({
        area: "Environment",
        item: spec.name,
        status: spec.strict ? "invalid" : "warning",
        message: `${spec.what} does not start with ${expected}.`,
        fix: `Check you copied the right token from ${spec.where}.`,
      });
      if (spec.strict) continue;
    } else if (spec.name === "OPENROUTER_MODEL" && !value.includes("/")) {
      findings.push({
        area: "Environment",
        item: spec.name,
        status: "warning",
        message: `"${value}" does not look like an OpenRouter model id (expected provider/model).`,
        fix: `Copy the id from ${spec.where}.`,
      });
    } else if (spec.required) {
      findings.push(ok("Environment", spec.name, "set"));
    }

    (env as Record<string, string>)[spec.name] = value;
  }

  return { findings, env };
}

/** Loads .env into process.env if the file exists. Real environment variables win. */
export function loadDotEnv(path = ".env"): Finding | null {
  if (existsSync(path)) {
    process.loadEnvFile(path);
    return null;
  }
  return {
    area: "Environment",
    item: ".env",
    status: "warning",
    message: "No .env file found; using only variables already set in the shell.",
    fix: "Copy .env.example to .env and fill it in.",
  };
}
