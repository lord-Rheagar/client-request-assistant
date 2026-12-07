import { type Http, ServiceError, request } from "../seed/http.ts";

/**
 * The model client (build plan 3.2): OpenAI-style chat completions with tool calling, sent to OpenRouter.
 * Written against the shared Http helper instead of the `openai` package, so tests stub fetch the same
 * way as every other port and no extra dependency is needed.
 */

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
/** One model turn may take a while on a long context; the loop's overall deadline still applies. */
const MODEL_TURN_TIMEOUT_MS = 90_000;

export interface ToolCall {
  id: string;
  name: string;
  /** The raw JSON string the model sent. Parsed and validated by the loop. */
  arguments: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatRequest {
  messages: ChatMessage[];
  tools: unknown[];
  signal?: AbortSignal;
}

export interface ChatResponse {
  text: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number };
  /** The model that answered, as OpenRouter reports it. */
  model: string | null;
  /** The provider OpenRouter routed this turn to. Runs can differ by provider (precision, tool-call handling). */
  provider: string | null;
}

/** What the loop needs from a model. Tests use a scripted fake. */
export interface ChatClient {
  readonly model: string;
  complete(req: ChatRequest): Promise<ChatResponse>;
}

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  referer?: string;
  title?: string;
}

/** Turns OpenRouter's error codes into something a person can act on. */
function explain(status: number, message: string): string {
  if (status === 401 || status === 403) return `the API key was rejected (${message}). Create a new key at https://openrouter.ai/settings/keys.`;
  if (status === 402) return `the account is out of credits (${message}). Add credits at https://openrouter.ai/settings/credits.`;
  if (status === 404 && /tool/i.test(message)) return `no provider for this model supports tool calling (${message}). Pick another model.`;
  if (status === 408) return `the model timed out (${message}).`;
  if (status === 429) return `rate limited after several retries (${message}).`;
  return `HTTP ${status}: ${message}`;
}

export function openRouterClient(h: Http, o: OpenRouterOptions): ChatClient {
  const headers: Record<string, string> = { Authorization: `Bearer ${o.apiKey}`, "Content-Type": "application/json" };
  if (o.referer) headers["HTTP-Referer"] = o.referer;
  if (o.title) headers["X-Title"] = o.title;

  return {
    model: o.model,
    async complete(req) {
      const body = {
        model: o.model,
        messages: req.messages,
        tools: req.tools,
        tool_choice: "auto",
        temperature: 0,
        // Only route to providers that honour every parameter sent, tools included. No `models` list, so
        // OpenRouter never switches to a different model mid-request (fallbacks off, plan 3.2).
        provider: { require_parameters: true },
      };
      const r = await request(h, OPENROUTER_URL, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal }, MODEL_TURN_TIMEOUT_MS);
      const err = r.body?.error;
      if (r.status !== 200 || err) {
        const status = Number(err?.code) || r.status;
        throw new ServiceError("OpenRouter", explain(status, String(err?.message ?? "no error message")));
      }
      const choice = r.body?.choices?.[0];
      if (!choice?.message) throw new ServiceError("OpenRouter", "the answer had no message.");
      const m = choice.message;
      const toolCalls: ToolCall[] = (m.tool_calls ?? [])
        .filter((c: any) => c?.function?.name)
        .map((c: any, i: number) => ({
          id: String(c.id ?? `call_${i}`),
          name: String(c.function.name),
          arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}),
        }));
      return {
        text: typeof m.content === "string" && m.content.trim() ? m.content : null,
        toolCalls,
        finishReason: choice.finish_reason ?? null,
        usage: { promptTokens: Number(r.body?.usage?.prompt_tokens ?? 0), completionTokens: Number(r.body?.usage?.completion_tokens ?? 0) },
        model: r.body?.model ?? null,
        provider: typeof r.body?.provider === "string" ? r.body.provider : null,
      };
    },
  };
}
