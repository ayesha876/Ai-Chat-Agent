import { describe, expect, it } from 'vitest';
import type { Completion, LLMProvider } from '../../src/adapters/llm/types.js';
import { decide } from '../../src/core/agent.js';
import { humanDelayMs } from '../../src/core/delay.js';
import { toChatTurns } from '../../src/core/history.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'fake' };

/** Returns the scripted outputs in order; an Error entry is thrown instead. */
function scripted(outputs: (string | Error)[]): LLMProvider & { calls: number } {
  const llm = {
    calls: 0,
    async complete(): Promise<Completion> {
      const next = outputs[llm.calls++];
      if (next instanceof Error) throw next;
      return { text: next ?? '', usage };
    },
  };
  return llm;
}

const input = { systemPrompt: 'S', history: [] };
const valid = '{"reply":"Ji","action":"reply"}';

describe('decide (validate + one retry)', () => {
  it('valid first time: one call', async () => {
    const llm = scripted([valid]);
    const r = await decide(llm, input);
    expect(r).toMatchObject({ ok: true, attempts: 1, failures: [] });
    expect(llm.calls).toBe(1);
  });

  it('invalid then valid: retries once and succeeds', async () => {
    const llm = scripted(['Sure! price is 1450', valid]);
    const r = await decide(llm, input);
    expect(r.ok).toBe(true);
    expect(r.ok && r.attempts).toBe(2);
    expect(r.failures).toMatchObject([{ attempt: 1, kind: 'invalid_output', sample: 'Sure! price is 1450' }]);
  });

  it('invalid twice: gives up after exactly 2 calls', async () => {
    const llm = scripted(['nope', '{"reply":""}', valid]);
    const r = await decide(llm, input);
    expect(r).toMatchObject({ ok: false, reason: 'invalid_output' });
    expect(llm.calls).toBe(2);
  });

  it('LLM errors count as failed attempts', async () => {
    const r = await decide(scripted([new Error('Gemini HTTP 503 UNAVAILABLE'), new Error('Gemini HTTP 503 UNAVAILABLE')]), input);
    expect(r).toMatchObject({ ok: false, reason: 'llm_error' });
    const ok = await decide(scripted([new Error('timeout'), valid]), input);
    expect(ok.ok).toBe(true);
  });

  it('a permanent LLM error (e.g. bad key) is not retried', async () => {
    const permanent = Object.assign(new Error('Gemini HTTP 400 INVALID_ARGUMENT'), { retryable: false });
    const llm = scripted([permanent, valid]);
    const r = await decide(llm, input);
    expect(r).toMatchObject({ ok: false, reason: 'llm_error' });
    expect(llm.calls).toBe(1);
  });
});

describe('humanDelayMs', () => {
  const rule = { min_seconds: 2, seconds_per_char: 0.04, max_seconds: 8 };
  it('is 0 in test mode', () => {
    expect(humanDelayMs('x'.repeat(100), 0, rule, true)).toBe(0);
  });
  it('scales with length, capped at max', () => {
    expect(humanDelayMs('x'.repeat(50), 0, rule, false)).toBe(4000); // 2 + 50*0.04
    expect(humanDelayMs('x'.repeat(1000), 0, rule, false)).toBe(8000);
  });
  it('subtracts the time already spent generating', () => {
    expect(humanDelayMs('x'.repeat(50), 3000, rule, false)).toBe(1000);
    expect(humanDelayMs('x'.repeat(50), 9000, rule, false)).toBe(0);
  });
});

describe('toChatTurns', () => {
  const at = new Date();
  it('keeps text, labels media, drops empty rows, keeps senders', () => {
    const turns = toChatTurns([
      { sender: 'customer', type: 'text', body: ' price? ', media: null, sentAt: at },
      { sender: 'customer', type: 'audio', body: null, media: { voice: true }, sentAt: at },
      { sender: 'customer', type: 'audio', body: null, media: {}, sentAt: at },
      { sender: 'customer', type: 'image', body: 'ye wala', media: {}, sentAt: at },
      { sender: 'owner', type: 'text', body: 'COD hai', media: null, sentAt: at },
      { sender: 'ai', type: 'text', body: '', media: null, sentAt: at },
    ]);
    expect(turns.map((t) => [t.sender, t.text])).toEqual([
      ['customer', 'price?'],
      ['customer', '[voice note]'],
      ['customer', '[audio file]'],
      ['customer', '[image] ye wala'],
      ['owner', 'COD hai'],
    ]);
  });
});
