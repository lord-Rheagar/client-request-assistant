import { ServiceError } from "../seed/http.ts";
import { type ChatClient, type ChatMessage, type ToolCall } from "./openrouter.ts";
import { parseProposal, type Proposal } from "./proposal.ts";
import { PROPOSE_TOOL, runTool, type ToolContext, toolDefinitions } from "./tools.ts";
import { quoteUntrusted, slackTime } from "./untrusted.ts";

/**
 * The agent loop (build plan 3.2): the model reads with the read tools and finishes with one
 * `propose_actions` call. It is bounded on every side, and every way out that is not a valid proposal
 * is the same fallback: "agent could not process this message", with the source link, for the PM.
 *
 * The loop does not decide anything. Its proposal goes to the policy engine (policy.ts), which applies
 * rules 1-9 whatever the model said.
 */

export interface LoopLimits {
  /** Read-tool calls per message (plan: 12). */
  maxToolCalls: number;
  /** Invalid outputs retried (bad arguments, unknown tool, no tool call): plan says at most twice. */
  maxRetries: number;
  /** Overall deadline for one message, model and tools together. */
  timeoutMs: number;
  /** Model turns per message, a backstop for a model that keeps talking. */
  maxTurns: number;
}

export const DEFAULT_LIMITS: LoopLimits = { maxToolCalls: 12, maxRetries: 2, timeoutMs: 180_000, maxTurns: 16 };

/** Longest tool result sent back to the model, so one big page cannot crowd out the rest. */
const MAX_TOOL_RESULT_CHARS = 12_000;

export type FallbackReason = "invalid_output" | "tool_limit" | "turn_limit" | "timeout" | "model_error";

export interface ToolCallRecord {
  name: string;
  arguments: string;
  ok: boolean;
  error?: string;
}

export interface LoopStats {
  model: string;
  /** Provider of each model turn, in order (null when OpenRouter did not say). */
  providers: (string | null)[];
  modelTurns: number;
  toolCalls: ToolCallRecord[];
  retries: number;
  promptTokens: number;
  completionTokens: number;
  ms: number;
}

export type AgentOutcome =
  | { status: "proposed"; proposal: Proposal; stats: LoopStats }
  | { status: "fallback"; reason: FallbackReason; detail: string; text: string; stats: LoopStats };

export interface AgentInput {
  client: ChatClient;
  ctx: ToolContext;
  systemPrompt: string;
  limits?: Partial<LoopLimits>;
  /** Called after each step, for logging and the terminal runner. */
  onStep?: (step: { kind: "model"; text: string | null; calls: string[] } | { kind: "tool"; record: ToolCallRecord }) => void;
}

/** The first message the model sees: the client's message as quoted data, and what to do with it. */
export function userMessage(ctx: ToolContext): string {
  const m = ctx.message;
  const person = m.userId ? ctx.engagement.roster.find((p) => p.slack === m.userId) : undefined;
  const ref = `slack:${m.ts}`;
  return [
    `A new message arrived in the client channel of the engagement "${ctx.engagement.name}".`,
    `Its source ref is ${ref}. It was posted at ${slackTime(m.ts)}.`,
    "",
    quoteUntrusted(m.text, { source: ref, author: person?.name ?? "unknown", role: person?.role ?? "not on roster", time: slackTime(m.ts) }),
    "",
    `Gather the context you need with the read tools, then call ${PROPOSE_TOOL} exactly once.`,
  ].join("\n");
}

const clip = (s: string) => (s.length > MAX_TOOL_RESULT_CHARS ? `${s.slice(0, MAX_TOOL_RESULT_CHARS)}\n[cut: result longer than ${MAX_TOOL_RESULT_CHARS} characters]` : s);

function parseArgs(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, error: "The arguments are not valid JSON. Send one JSON object." };
  }
}

export async function runAgent(input: AgentInput): Promise<AgentOutcome> {
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  // A ref'd timer (AbortSignal.timeout's is not), so a stuck model call ends in the fallback instead of
  // letting the process exit with the request unanswered.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("deadline")), limits.timeoutMs);
  try {
    return await loop(input, limits, ac.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function loop(input: AgentInput, limits: LoopLimits, deadline: AbortSignal): Promise<AgentOutcome> {
  const { client, ctx } = input;
  const started = Date.now();
  const tools = toolDefinitions();
  const stats: LoopStats = { model: client.model, providers: [], modelTurns: 0, toolCalls: [], retries: 0, promptTokens: 0, completionTokens: 0, ms: 0 };
  const messages: ChatMessage[] = [
    { role: "system", content: input.systemPrompt },
    { role: "user", content: userMessage(ctx) },
  ];

  const done = (): LoopStats => ({ ...stats, ms: Date.now() - started });
  const fallback = (reason: FallbackReason, detail: string): AgentOutcome => {
    const link = ctx.message.permalink ?? `message ${ctx.message.ts} in the client channel`;
    return {
      status: "fallback",
      reason,
      detail,
      text: `The agent could not process this message (${detail}). Please check it yourself: ${link}`,
      stats: done(),
    };
  };
  /** Counts one invalid output; true when the retries are used up. */
  const invalid = () => ++stats.retries > limits.maxRetries;
  let readsLeft = limits.maxToolCalls;
  let warnedAtLimit = false;

  while (true) {
    if (stats.modelTurns >= limits.maxTurns) return fallback("turn_limit", `no proposal after ${limits.maxTurns} model turns`);

    let res;
    try {
      res = await client.complete({ messages, tools, signal: deadline });
    } catch (e) {
      if (deadline.aborted) return fallback("timeout", `no proposal within ${Math.round(limits.timeoutMs / 1000)} seconds`);
      if (e instanceof ServiceError) return fallback("model_error", e.message);
      throw e;
    }
    stats.modelTurns++;
    stats.providers.push(res.provider);
    stats.promptTokens += res.usage.promptTokens;
    stats.completionTokens += res.usage.completionTokens;
    input.onStep?.({ kind: "model", text: res.text, calls: res.toolCalls.map((c) => c.name) });

    messages.push({
      role: "assistant",
      content: res.text,
      ...(res.toolCalls.length
        ? { tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) }
        : {}),
    });

    if (res.toolCalls.length === 0) {
      if (invalid()) return fallback("invalid_output", "the model answered without calling propose_actions");
      messages.push({ role: "user", content: `Do not answer in text. Use the read tools if you need more context, then call ${PROPOSE_TOOL}.` });
      continue;
    }

    let proposal: Proposal | null = null;
    let outOfReads = false;
    let retriesUsedUp = false;
    const reply = (c: ToolCall, content: string) => messages.push({ role: "tool", tool_call_id: c.id, content });
    const record = (r: ToolCallRecord) => {
      stats.toolCalls.push(r);
      input.onStep?.({ kind: "tool", record: r });
    };

    // Every tool call gets an answer, or the next request is malformed.
    for (const c of res.toolCalls) {
      const args = parseArgs(c.arguments);

      if (c.name === PROPOSE_TOOL) {
        if (proposal) {
          reply(c, "Ignored: a valid propose_actions call was already received for this message.");
          continue;
        }
        const parsed = args.ok ? parseProposal(args.value) : { ok: false as const, error: args.error };
        record({ name: c.name, arguments: c.arguments, ok: parsed.ok, error: parsed.ok ? undefined : parsed.error });
        if (parsed.ok) {
          proposal = parsed.proposal;
          reply(c, "Received.");
        } else {
          retriesUsedUp ||= invalid();
          reply(c, `Error: ${parsed.error}\nFix these and call ${PROPOSE_TOOL} again.`);
        }
        continue;
      }

      if (readsLeft <= 0) {
        outOfReads = true;
        record({ name: c.name, arguments: c.arguments, ok: false, error: "tool limit reached" });
        reply(c, `Error: the limit of ${limits.maxToolCalls} read-tool calls is reached. Call ${PROPOSE_TOOL} now with what you have.`);
        continue;
      }
      readsLeft--;

      if (!args.ok) {
        retriesUsedUp ||= invalid();
        record({ name: c.name, arguments: c.arguments, ok: false, error: args.error });
        reply(c, `Error: ${args.error}`);
        continue;
      }
      let r;
      try {
        r = await runTool(c.name, args.value, ctx);
      } catch (e) {
        // A bug or an unexpected failure in a reader: tell the model, keep the loop's guarantees.
        r = { ok: false as const, error: `the tool failed: ${e instanceof Error ? e.message : String(e)}`, kind: "failed" as const };
      }
      if (!r.ok && r.kind === "invalid") retriesUsedUp ||= invalid();
      record({ name: c.name, arguments: c.arguments, ok: r.ok, error: r.ok ? undefined : r.error });
      reply(c, r.ok ? clip(JSON.stringify(r.result)) : `Error: ${r.error}`);
    }

    if (proposal) return { status: "proposed", proposal, stats: done() };
    if (retriesUsedUp) return fallback("invalid_output", `invalid tool calls after ${limits.maxRetries} retries`);
    // One more turn is allowed after the limit is hit, to call propose_actions; a second miss ends it.
    if (outOfReads) {
      if (warnedAtLimit) return fallback("tool_limit", `more than ${limits.maxToolCalls} read-tool calls`);
      warnedAtLimit = true;
    }
  }
}
