import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeProvider, MAX_TOOL_ROUNDS } from '../../src/adapters/llm/claude.js';
import { GeminiProvider } from '../../src/adapters/llm/gemini.js';
import type { ChatTurn, LlmTool } from '../../src/adapters/llm/types.js';

const at = new Date('2026-12-08T10:00:00Z');
const history: ChatTurn[] = [{ sender: 'customer', text: '12 SG shirts DTF 10x10 inch', at }];
const REPLY = JSON.stringify({ reply: 'Rs 1250 per piece', action: 'reply', handoff_reason: null, order: null });

const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 };
const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
const toolUse = (id: string, input: unknown = { product: 'sg_shirt' }) => ({ type: 'tool_use', id, name: 'quote_price', input });
const text = (t = REPLY) => ({ type: 'text', text: t, citations: null });

function message(content: unknown[], stop_reason: string): Anthropic.Message {
  return { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content, stop_reason, usage } as unknown as Anthropic.Message;
}

function provider(answers: Anthropic.Message[]) {
  const bodies: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create = vi.fn(async (body: Anthropic.MessageCreateParamsNonStreaming) => {
    bodies.push(body);
    return answers[Math.min(bodies.length, answers.length) - 1] as Anthropic.Message;
  });
  return { llm: new ClaudeProvider({ apiKey: '', model: 'claude-haiku-5-5', client: { messages: { create } } }), bodies };
}

function fakeTool(): LlmTool & { inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    definition: { name: 'quote_price', description: 'd', strict: true, input_schema: { type: 'object', properties: {} } },
    run: (input) => {
      inputs.push(input);
      return '{"status":"ok"}';
    },
  };
}

describe('Claude with the calculator', () => {
  it('runs the tool, sends the result back with the untouched answer, and returns the final text', async () => {
    const first = message([thinking, toolUse('t1')], 'tool_use');
    const { llm, bodies } = provider([first, message([text()], 'end_turn')]);
    const tool = fakeTool();
    const out = await llm.complete({ systemPrompt: 'S', history, tool });

    expect(out.text).toBe(REPLY);
    expect(tool.inputs).toEqual([{ product: 'sg_shirt' }]);
    expect(bodies[0]?.tools).toEqual([tool.definition]);
    expect(bodies[1]?.messages.slice(-2)).toEqual([
      { role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"status":"ok"}' }] },
    ]);
  });

  it('answers several calls in one message and adds up the tokens of all calls', async () => {
    const { llm, bodies } = provider([message([toolUse('a'), toolUse('b')], 'tool_use'), message([text()], 'end_turn')]);
    const out = await llm.complete({ systemPrompt: 'S', history, tool: fakeTool() });
    expect(bodies[1]?.messages.at(-1)?.content).toHaveLength(2);
    expect(out.usage).toMatchObject({ inputTokens: 2220, outputTokens: 40, cachedTokens: 2000, cacheWriteTokens: 20, calls: 2 });
  });

  it('never loops forever: the last call may not use the tool any more', async () => {
    const { llm, bodies } = provider([message([toolUse('x')], 'tool_use')]);
    const tool = fakeTool();
    const out = await llm.complete({ systemPrompt: 'S', history, tool });
    expect(bodies).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(bodies.at(-1)?.tool_choice).toEqual({ type: 'none' });
    expect(tool.inputs).toHaveLength(MAX_TOOL_ROUNDS);
    expect(out.text).toBe('');
  });

  it('does not run a tool call that was cut off', async () => {
    const { llm, bodies } = provider([message([toolUse('x')], 'max_tokens')]);
    const tool = fakeTool();
    await llm.complete({ systemPrompt: 'S', history, tool });
    expect(tool.inputs).toEqual([]);
    expect(bodies).toHaveLength(1);
  });

  it('without a tool the request has no tools, as before', () => {
    const { llm } = provider([]);
    const body = llm.requestBody({ systemPrompt: 'S', history });
    expect(body).not.toHaveProperty('tools');
    expect(body.system).toHaveLength(1);
  });
});

describe('changing parts stay after the cached prompt', () => {
  it('chat notes are a customer-side message, never part of the instructions', () => {
    const { llm } = provider([]);
    const body = llm.requestBody({
      systemPrompt: 'S',
      notes: '{"order":{"city":"Lahore"}}',
      history: [{ sender: 'ai', text: 'Naam bata dein', at }, { sender: 'customer', text: 'Ali', at }],
    });
    expect(JSON.stringify(body.system)).not.toContain('Lahore');
    // The shop's own question is kept: "Ali" answers it.
    expect(body.messages).toEqual([
      { role: 'user', content: expect.stringContaining('{"order":{"city":"Lahore"}}') },
      { role: 'assistant', content: 'Naam bata dein' },
      { role: 'user', content: 'Ali' },
    ]);
  });

  it('a correction follows the cached prompt and leaves it unchanged', () => {
    const { llm } = provider([]);
    const body = llm.requestBody({ systemPrompt: 'S', history, correction: '999 did not come from quote_price' });
    expect(body.system).toEqual([
      { type: 'text', text: 'S', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: expect.stringContaining('999 did not come from quote_price') },
    ]);
  });
});

it('the Gemini backup refuses a chat that needs the calculator, without calling the API', async () => {
  const fetchImpl = vi.fn();
  const llm = new GeminiProvider({ apiKey: 'k', model: 'g', fetchImpl: fetchImpl as unknown as typeof fetch });
  await expect(llm.complete({ systemPrompt: 'S', history, tool: fakeTool() })).rejects.toMatchObject({ retryable: false });
  expect(fetchImpl).not.toHaveBeenCalled();
});
