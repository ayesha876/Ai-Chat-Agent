/**
 * Claude provider (Anthropic Messages API, official SDK).
 *  - The system prompt (which already contains the knowledge block) is sent as one
 *    text block with cache_control, so repeat turns read it from the prompt cache.
 *    It is built once at startup and never changes per request, so the cache prefix is stable.
 *  - The API key is passed to the SDK only; it is never logged or put in error messages.
 *  - Temporary errors (429, 5xx, network, timeout) are retried by the SDK itself.
 *  - Structured output (json_schema) makes the API return the agent JSON every time;
 *    core/agentOutput.ts still validates it, like for every provider.
 */
import Anthropic from '@anthropic-ai/sdk';
import { logger } from '../../logger.js';
import type { ChatTurn, Completion, CompletionInput, LLMProvider } from './types.js';

/** Room for adaptive thinking plus a short JSON reply; a cut-off JSON is unusable. */
const MAX_OUTPUT_TOKENS = 4096;
/** Chat replies are simple: low effort keeps them fast and cheap. */
const EFFORT = 'low' as const;

const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });

/**
 * Structured output: the API guarantees the reply is JSON in exactly this shape (the same
 * shape core/agentOutput.ts validates), so the model can no longer answer in plain text.
 */
export const AGENT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    action: { type: 'string', enum: ['reply', 'order_complete', 'handoff'] },
    handoff_reason: nullable({ type: 'string' }),
    order: nullable({
      type: 'object',
      properties: {
        name: nullable({ type: 'string' }),
        phone: nullable({ type: 'string' }),
        city: nullable({ type: 'string' }),
        address: nullable({ type: 'string' }),
        product: nullable({ type: 'string', description: 'product code, name and size, e.g. "P-15 2-Layers Crate 12x12"' }),
        quantity: nullable({ type: 'integer' }),
      },
      required: ['name', 'phone', 'city', 'address', 'product', 'quantity'],
      additionalProperties: false,
    }),
  },
  required: ['reply', 'action', 'handoff_reason', 'order'],
  additionalProperties: false,
} as const;

export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ClaudeError';
  }
}

/** The part of the SDK client this provider uses (lets tests inject a fake). */
export interface MessagesClient {
  messages: { create(body: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface ClaudeOptions {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  client?: MessagesClient;
}

/**
 * Customer turns become "user"; AI and owner turns are both the shop, so "assistant".
 * Consecutive same-side turns are merged. Leading shop turns are dropped (the history
 * window can start mid-chat), so the conversation starts with the customer.
 */
export function toClaudeMessages(history: readonly ChatTurn[]): Anthropic.MessageParam[] {
  const firstCustomer = history.findIndex((t) => t.sender === 'customer');
  const turns = firstCustomer === -1 ? [] : history.slice(firstCustomer);
  return turns.reduce<Anthropic.MessageParam[]>((acc, turn) => {
    const role = turn.sender === 'customer' ? 'user' : 'assistant';
    const last = acc[acc.length - 1];
    if (last && last.role === role) {
      return [...acc.slice(0, -1), { role, content: `${String(last.content)}\n${turn.text}` }];
    }
    return [...acc, { role, content: turn.text }];
  }, []);
}

/** Maps SDK errors to retryable / permanent, with a message that never contains the key. */
function toClaudeError(err: unknown): ClaudeError {
  if (err instanceof Anthropic.AuthenticationError) return new ClaudeError('Claude HTTP 401 invalid API key', false);
  if (err instanceof Anthropic.PermissionDeniedError) return new ClaudeError('Claude HTTP 403 permission denied', false);
  if (err instanceof Anthropic.NotFoundError) return new ClaudeError('Claude HTTP 404 model not found', false);
  if (err instanceof Anthropic.BadRequestError) return new ClaudeError(`Claude HTTP 400 ${err.message}`, false);
  if (err instanceof Anthropic.RateLimitError) return new ClaudeError('Claude HTTP 429 rate limit', true);
  if (err instanceof Anthropic.APIConnectionError) return new ClaudeError('Claude connection error or timeout', true);
  if (err instanceof Anthropic.APIError) return new ClaudeError(`Claude HTTP ${err.status ?? '?'}`, true);
  return new ClaudeError(`Claude error: ${(err as Error).message}`, true);
}

export class ClaudeProvider implements LLMProvider {
  private readonly client: MessagesClient;
  private readonly model: string;

  constructor(opts: ClaudeOptions) {
    if (!opts.client && !opts.apiKey) throw new Error('ClaudeProvider needs an API key (ANTHROPIC_API_KEY)');
    this.model = opts.model;
    this.client =
      opts.client ??
      new Anthropic({ apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 30_000, maxRetries: opts.maxRetries ?? 2 });
  }

  requestBody(input: CompletionInput): Anthropic.MessageCreateParamsNonStreaming {
    const messages = toClaudeMessages(input.history);
    if (messages.length === 0 || messages[messages.length - 1]?.role !== 'user') {
      // The API does not accept a conversation that ends with the shop's own message.
      throw new ClaudeError('conversation must end with a customer message', false);
    }
    return {
      model: this.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: { effort: EFFORT, format: { type: 'json_schema', schema: AGENT_OUTPUT_SCHEMA } },
      system: [{ type: 'text', text: input.systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages,
    };
  }

  async complete(input: CompletionInput): Promise<Completion> {
    const body = this.requestBody(input);
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create(body);
    } catch (err) {
      throw toClaudeError(err);
    }
    if (res.stop_reason !== 'end_turn') {
      // e.g. max_tokens (cut-off JSON) or refusal; the text is then validated and usually rejected.
      logger.warn({ stopReason: res.stop_reason, model: this.model }, 'claude reply did not finish normally');
    }
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const u = res.usage;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    return {
      text,
      usage: {
        // Total prompt size, like Gemini's promptTokenCount (uncached + cache read + cache write).
        inputTokens: u.input_tokens + cacheRead + cacheWrite,
        outputTokens: u.output_tokens,
        cachedTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        // Thinking is billed inside output_tokens; the API does not report it separately.
        thinkingTokens: 0,
        model: res.model ?? this.model,
      },
    };
  }
}
