import { describe, expect, it, vi } from 'vitest';
import { GeminiError, GeminiProvider, toGeminiContents } from '../../src/adapters/llm/gemini.js';
import type { ChatTurn } from '../../src/adapters/llm/types.js';

const KEY = 'AIzaTEST_key_that_must_never_leak_1234567';
const at = new Date('2026-11-05T10:00:00Z');

function okResponse(text: string, extra: object = {}) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 5 },
      modelVersion: 'gemini-3.6-flash',
      ...extra,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const errResponse = (status: number, s = 'UNAVAILABLE') =>
  new Response(JSON.stringify({ error: { status: s, message: 'nope' } }), { status });

function provider(fetchImpl: typeof fetch, extra: object = {}) {
  return new GeminiProvider({ apiKey: KEY, model: 'gemini-3.6-flash', fetchImpl, sleep: async () => {}, ...extra });
}

const history: ChatTurn[] = [
  { sender: 'customer', text: 'price?', at },
  { sender: 'ai', text: '1450', at },
  { sender: 'owner', text: 'COD bhi hai', at },
  { sender: 'customer', text: 'ok', at },
];

describe('toGeminiContents', () => {
  it('maps customer -> user, AI and owner -> model, and merges consecutive same-side turns', () => {
    expect(toGeminiContents(history)).toEqual([
      { role: 'user', parts: [{ text: 'price?' }] },
      { role: 'model', parts: [{ text: '1450' }, { text: 'COD bhi hai' }] },
      { role: 'user', parts: [{ text: 'ok' }] },
    ]);
  });

  it('drops shop turns before the first customer turn (cut history window)', () => {
    const cut: ChatTurn[] = [{ sender: 'owner', text: 'old', at }, { sender: 'ai', text: 'older', at }, ...history];
    expect(toGeminiContents(cut)[0]).toEqual({ role: 'user', parts: [{ text: 'price?' }] });
    expect(toGeminiContents([{ sender: 'ai', text: 'x', at }])).toEqual([]);
  });
});

describe('GeminiProvider', () => {
  it('sends system prompt, history and JSON mode; key only in the header', async () => {
    const fetchImpl = vi.fn(async () => okResponse('{"reply":"hi","action":"reply"}'));
    const out = await provider(fetchImpl as unknown as typeof fetch).complete({ systemPrompt: 'SYS', history });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent');
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    const body = JSON.parse(String(init.body));
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'SYS' }] });
    expect(body.contents).toHaveLength(3);
    expect(body.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'low' },
    });
    expect(out.text).toBe('{"reply":"hi","action":"reply"}');
    expect(out.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cachedTokens: 0,
      thinkingTokens: 5,
      model: 'gemini-3.6-flash',
    });
  });

  it('omits thinkingConfig when thinking level is empty', async () => {
    const fetchImpl = vi.fn(async () => okResponse('{}'));
    await provider(fetchImpl as unknown as typeof fetch, { thinkingLevel: '' }).complete({ systemPrompt: 'S', history });
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.generationConfig.thinkingConfig).toBeUndefined();
  });

  it('ignores thought parts and returns empty text when the model was blocked', async () => {
    const thought = vi.fn(async () =>
      okResponse('', { candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: '{"a":1}' }] } }] }),
    );
    expect((await provider(thought as unknown as typeof fetch).complete({ systemPrompt: 'S', history })).text).toBe('{"a":1}');

    const blocked = vi.fn(async () => okResponse('', { candidates: [{ finishReason: 'SAFETY' }] }));
    expect((await provider(blocked as unknown as typeof fetch).complete({ systemPrompt: 'S', history })).text).toBe('');
  });

  it('retries 503 / 429 (free tier "high demand") and then succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(errResponse(503))
      .mockResolvedValueOnce(errResponse(429, 'RESOURCE_EXHAUSTED'))
      .mockResolvedValueOnce(okResponse('{"reply":"hi","action":"reply"}'));
    const out = await provider(fetchImpl).complete({ systemPrompt: 'S', history });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(out.text).toContain('hi');
  });

  it('a used-up DAILY quota is not retried and says so; a per-minute limit is retried', async () => {
    const quota429 = (quotaId: string) =>
      new Response(
        JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId }] }] } }),
        { status: 429 },
      );
    const daily = vi.fn(async () => quota429('GenerateRequestsPerDayPerProjectPerModel-FreeTier'));
    const err = await provider(daily as unknown as typeof fetch)
      .complete({ systemPrompt: 'S', history })
      .catch((e: GeminiError) => e);
    expect(daily).toHaveBeenCalledTimes(1);
    expect(err).toMatchObject({ message: 'Gemini HTTP 429 RESOURCE_EXHAUSTED (daily quota)', retryable: false });

    const perMinute = vi
      .fn()
      .mockResolvedValueOnce(quota429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier'))
      .mockResolvedValueOnce(okResponse('{}'));
    await provider(perMinute).complete({ systemPrompt: 'S', history });
    expect(perMinute).toHaveBeenCalledTimes(2);
  });

  it('retries network errors', async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(okResponse('{}'));
    await provider(fetchImpl).complete({ systemPrompt: 'S', history });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry permanent errors (bad request, bad key)', async () => {
    const fetchImpl = vi.fn(async () => errResponse(400, 'INVALID_ARGUMENT'));
    await expect(provider(fetchImpl as unknown as typeof fetch).complete({ systemPrompt: 'S', history })).rejects.toBeInstanceOf(
      GeminiError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up after max attempts, and the error never contains the key', async () => {
    const fetchImpl = vi.fn(async () => errResponse(503));
    const err = await provider(fetchImpl as unknown as typeof fetch)
      .complete({ systemPrompt: 'S', history })
      .catch((e: Error) => e);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(String((err as Error).message)).toBe('Gemini HTTP 503 UNAVAILABLE');
    expect(JSON.stringify(err)).not.toContain(KEY);
  });

  it('refuses to start without a key', () => {
    expect(() => new GeminiProvider({ apiKey: '', model: 'm' })).toThrow(/GEMINI_API_KEY/);
  });
});
