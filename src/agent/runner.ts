import type { Config } from "../config/config.ts";
import type { Http } from "../seed/http.ts";
import { notionPort } from "../seed/notion.ts";
import type { AgentRunner } from "../slack/handlers.ts";
import { runAgent } from "./loop.ts";
import { openRouterClient } from "./openrouter.ts";
import { loadSystemPrompt } from "./prompt.ts";
import { linearReader, type Readers, slackReader } from "./readers.ts";
import { startLedger, type ToolContext } from "./tools.ts";

/** The agent loop wired to the real read tools and OpenRouter, for npm start. */
export function makeAgentRunner(o: {
  http: Http;
  config: Config;
  slackBotToken: string;
  linearApiKey: string;
  notionToken: string;
  openRouter: { apiKey: string; model: string; referer?: string; title?: string };
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}): AgentRunner {
  const readers: Readers = {
    slack: slackReader(o.http, o.slackBotToken),
    linear: linearReader(o.http, o.linearApiKey),
    notion: notionPort(o.http, o.notionToken),
  };
  const client = openRouterClient(o.http, o.openRouter);

  return async (engagement, message) => {
    const ledger = startLedger(message);
    const ctx: ToolContext = { engagement, readers, ledger, message: { ts: message.ts, text: message.text, userId: message.userId, permalink: message.permalink } };
    const outcome = await runAgent({
      client,
      ctx,
      systemPrompt: loadSystemPrompt({ engagement, automation: o.config.automation }),
      onStep: (s) => {
        if (s.kind === "tool") o.log?.("agent tool call", { tool: s.record.name, ok: s.record.ok, ...(s.record.error ? { error: s.record.error.split("\n")[0] } : {}) });
      },
    });
    return { outcome, ledger };
  };
}
