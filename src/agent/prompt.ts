import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EngagementConfig } from "../config/config.ts";
import { DEFAULT_LIMITS } from "./loop.ts";

/** prompts/system.md, versioned with the code (build plan 7.1). */
export const SYSTEM_PROMPT_PATH = fileURLToPath(new URL("../../prompts/system.md", import.meta.url));

const TOPIC_WORDS: Record<string, string> = { scope: "scope", delivery_date: "delivery dates", version: "the version reviewed" };

/** Fills the template's {{placeholders}}. Throws if one is left, so a typo cannot reach the model. */
export function renderSystemPrompt(
  template: string,
  o: { engagement: EngagementConfig; automation: readonly string[]; maxToolCalls?: number },
): string {
  const topics = o.engagement.lead_confirmation_required.map((t) => TOPIC_WORDS[t] ?? t);
  const values: Record<string, string> = {
    engagement: o.engagement.name,
    lead_topics: topics.length ? topics.join(", ") : "scope, versions and delivery dates",
    automation: o.automation.length ? o.automation.map((a) => `\`${a}\``).join(", ") : "none",
    max_tool_calls: String(o.maxToolCalls ?? DEFAULT_LIMITS.maxToolCalls),
    pending_verification_state: o.engagement.linear.states.pending_verification,
    needs_lead_state: o.engagement.linear.states.needs_lead,
  };
  const out = template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => values[k] ?? m);
  const left = out.match(/\{\{\w+\}\}/g);
  if (left) throw new Error(`System prompt has unknown placeholders: ${[...new Set(left)].join(", ")}`);
  return out;
}

export function loadSystemPrompt(o: Parameters<typeof renderSystemPrompt>[1], path = SYSTEM_PROMPT_PATH): string {
  return renderSystemPrompt(readFileSync(path, "utf8"), o);
}
