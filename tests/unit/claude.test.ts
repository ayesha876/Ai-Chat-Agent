import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_OUTPUT_SCHEMA,
  ClaudeError,
  ClaudeProvider,
  type MessagesClient,
  toClaudeMessages,
} from '../../src/adapters/llm/claude.js';
import { parseAgentOutput } from '../../src/core/agentOutput.js';
import type { ChatTurn } from '../../src/adapters/llm/types.js';

const at = new Date('2026-11-14T10:00:00Z');
const REPLY = JSON.stringify({ reply: 'P-09 18x18 Rs 2100 hai.', action: 'reply', handoff_reason: '', order: null });

function message(overrides: Partial<Anthropic.Message> = {}): Anthropic.Message {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: REPLY, citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 60, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
    ...overrides,
  } as Anthropic.Message;
}

function fakeClient(impl: MessagesClient['messages']['create']): MessagesClient {
  return { messages: { create: vi.fn(impl) } };
}

const history: ChatTurn[] = [
  { sender: 'ai', text: 'leading shop turn is dropped', at },
  { sender: 'customer', text: 'P-09 price?', at },
  { sender: 'ai', text: '2100 se shuru', at },
  { sender: 'owner', text: 'SET 9300 ka hai', at },
  { sender: 'customer', text: 'ok', at },
];

describe('toClaudeMessages', () => {
  it('maps customer -> user, AI and owner -> assistant, merges same side, starts with the customer', () => {
    expect(toClaudeMessages(history)).toEqual([
      { role: 'user', content: 'P-09 price?' },
      { role: 'assistant', content: '2100 se shuru\nSET 9300 ka hai' },
      { role: 'user', content: 'ok' },
    ]);
  });
});

describe('ClaudeProvider', () => {
  it('caches the system prompt and sends the configured model with low effort', () => {
    const p = new ClaudeProvider({ apiKey: '', model: 'claude-haiku-5-5', client: fakeClient(async () => message()) });
    const body = p.requestBody({ systemPrompt: 'SYSTEM + KNOWLEDGE', history });
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: AGENT_OUTPUT_SCHEMA } });
    expect(body.system).toEqual([{ type: 'text', text: 'SYSTEM + KNOWLEDGE', cache_control: { type: 'ephemeral' } }]);
  });

  it('returns the text and usage with cached tokens counted in the prompt size', async () => {
    const p = new ClaudeProvider({
      apiKey: '',
      model: 'claude-haiku-5-5',
      client: fakeClient(async () =>
        message({ usage: { input_tokens: 40, output_tokens: 60, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500 } as Anthropic.Usage }),
      ),
    });
    const out = await p.complete({ systemPrompt: 's', history });
    expect(out.text).toBe(REPLY);
    expect(out.usage).toEqual({
      inputTokens: 9540,
      outputTokens: 60,
      cachedTokens: 9000,
      cacheWriteTokens: 500,
      thinkingTokens: 0,
      model: 'claude-haiku-5-5',
    });
  });

  it('ignores thinking blocks and joins text blocks', async () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 'x' },
      { type: 'text', text: '{"reply":"a",', citations: null },
      { type: 'text', text: '"action":"reply"}', citations: null },
    ] as Anthropic.ContentBlock[];
    const p = new ClaudeProvider({ apiKey: '', model: 'm', client: fakeClient(async () => message({ content })) });
    expect((await p.complete({ systemPrompt: 's', history })).text).toBe('{"reply":"a","action":"reply"}');
  });

  it('refuses a conversation that ends with the shop, without calling the API', async () => {
    const create = vi.fn(async () => message());
    const p = new ClaudeProvider({ apiKey: '', model: 'm', client: { messages: { create } } });
    const endsWithShop: ChatTurn[] = [...history, { sender: 'owner', text: 'hello', at }];
    await expect(p.complete({ systemPrompt: 's', history: endsWithShop })).rejects.toMatchObject({ retryable: false });
    expect(create).not.toHaveBeenCalled();
  });

  it('marks a bad key as permanent and never puts the key in the error', async () => {
    const key = 'sk-ant-TEST-key-that-must-never-leak-123456';
    const authError = new Anthropic.AuthenticationError(401, { error: { message: 'invalid x-api-key' } }, 'invalid', new Headers());
    const p = new ClaudeProvider({ apiKey: key, model: 'm', client: fakeClient(async () => Promise.reject(authError)) });
    const err = (await p.complete({ systemPrompt: 's', history }).catch((e: unknown) => e)) as ClaudeError;
    expect(err).toBeInstanceOf(ClaudeError);
    expect(err.retryable).toBe(false);
    expect(err.message).not.toContain(key);
  });

  it('marks rate limits and connection errors as retryable', async () => {
    const rate = new Anthropic.RateLimitError(429, {}, 'rate', new Headers());
    const p1 = new ClaudeProvider({ apiKey: '', model: 'm', client: fakeClient(async () => Promise.reject(rate)) });
    await expect(p1.complete({ systemPrompt: 's', history })).rejects.toMatchObject({ retryable: true });
    const conn = new Anthropic.APIConnectionError({ message: 'down' });
    const p2 = new ClaudeProvider({ apiKey: '', model: 'm', client: fakeClient(async () => Promise.reject(conn)) });
    await expect(p2.complete({ systemPrompt: 's', history })).rejects.toMatchObject({ retryable: true });
  });

  it('schema requires every field and allows no extras, and a schema-shaped order passes our validator', () => {
    expect(AGENT_OUTPUT_SCHEMA.required).toEqual(['reply', 'action', 'handoff_reason', 'order']);
    expect(AGENT_OUTPUT_SCHEMA.additionalProperties).toBe(false);
    const sample = {
      reply: 'Order confirm ho gaya.',
      action: 'order_complete',
      handoff_reason: null,
      order: { name: 'Sana', phone: '03337654321', city: 'Lahore', address: 'House 21', product: 'P-15 12x12', quantity: 2 },
    };
    expect(parseAgentOutput(JSON.stringify(sample)).ok).toBe(true);
  });

  it('needs an API key when no client is injected', () => {
    expect(() => new ClaudeProvider({ apiKey: '', model: 'm' })).toThrow(/ANTHROPIC_API_KEY/);
  });
});
