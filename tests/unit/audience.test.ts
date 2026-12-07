import { describe, expect, it, vi } from 'vitest';
import {
  ClaudeClassifier,
  MockClassifier,
  NoClassifier,
  classifierSystemPrompt,
  toLabel,
} from '../../src/adapters/llm/classifier.js';
import { parseAdminCommand } from '../../src/core/adminCommands.js';
import { customerKeyword } from '../../src/core/audience.js';

describe('customerKeyword (free check before the classifier)', () => {
  it('a product code means customer', () => {
    expect(customerKeyword(['K-12 kitne ka hai?'])).toBe('K-12');
    expect(customerKeyword(['p09 chahiye'])).toBe('p09');
    expect(customerKeyword(['D 15 available?'])).toBe('D 15');
  });

  it('shopping words mean customer (Roman Urdu, English, Urdu script)', () => {
    expect(customerKeyword(['bhai qeemat batao'])).toBe('qeemat');
    expect(customerKeyword(['Is COD available?'])).not.toBeNull();
    expect(customerKeyword(['ye kitnay ka hai'])).toBe('kitnay ka');
    expect(customerKeyword(['اس کی قیمت؟'])).toBe('قیمت');
  });

  it('greetings and personal messages are not decided here', () => {
    expect(customerKeyword(['assalam o alaikum'])).toBeNull();
    expect(customerKeyword(['bhai shaam ko ghar aa jana'])).toBeNull();
    expect(customerKeyword(['hp-200x printer'])).toBeNull();
  });

  it('whole words only: "settle" is not "set", "border" is not "order"', () => {
    expect(customerKeyword(['bill settle karo', 'border par hoon'])).toBeNull();
  });

  it('checks every message of a burst', () => {
    expect(customerKeyword(['salam', 'rate kya hai'])).toBe('rate');
  });
});

describe('classifier providers', () => {
  it('toLabel accepts only known labels', () => {
    expect(toLabel({ label: 'courier' })).toBe('courier');
    expect(toLabel({ label: 'boss' })).toBe('unclear');
    expect(toLabel(null)).toBe('unclear');
  });

  it('mock: personal / supplier / courier word lists, otherwise unclear; counts calls', async () => {
    const m = new MockClassifier();
    expect((await m.classify(['bhai shaam ko ghar aa jana'])).label).toBe('personal');
    expect((await m.classify(['rider pickup ke liye kal aayega'])).label).toBe('courier');
    // A buyer asking about their own parcel is a customer, never a courier.
    expect((await m.classify(['mera parcel 10 din se nahi aaya'])).label).toBe('unclear');
    expect((await m.classify(['assalam o alaikum'])).label).toBe('unclear');
    expect(m.calls).toBe(4);
  });

  it('none (Gemini backup): always unclear', async () => {
    expect((await new NoClassifier().classify()).label).toBe('unclear');
  });

  it('claude: tiny request with a one-label schema, parses the label and usage', async () => {
    const create = vi.fn(async () => ({
      content: [{ type: 'text', text: '{"label":"personal"}' }],
      usage: { input_tokens: 210, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      model: 'claude-haiku-5-5',
      stop_reason: 'end_turn',
    }));
    const c = new ClaudeClassifier({ apiKey: '', model: 'claude-haiku-5-5', client: { messages: { create } } as never });
    const result = await c.classify(['bhai shaam ko ghar aa jana'], 'Test Store');
    expect(result.label).toBe('personal');
    expect(result.usage).toMatchObject({ inputTokens: 210, outputTokens: 6, model: 'claude-haiku-5-5' });

    const body = c.requestBody(['hi'], 'Test Store');
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.max_tokens).toBeLessThanOrEqual(64);
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(JSON.stringify(body.output_config)).toContain('"enum":["customer","personal","supplier","courier","unclear"]');
  });

  it('claude: unparseable output -> unclear (= customer), never a crash', async () => {
    const create = vi.fn(async () => ({
      content: [{ type: 'text', text: 'not json' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'claude-haiku-5-5',
    }));
    const c = new ClaudeClassifier({ apiKey: '', model: 'm', client: { messages: { create } } as never });
    expect((await c.classify(['?'], 'S')).label).toBe('unclear');
  });

  it('system prompt names the shop and keeps buyers with delivery problems as customers', () => {
    const prompt = classifierSystemPrompt('The Crafted Wood');
    expect(prompt).toContain('The Crafted Wood');
    expect(prompt).toContain('THEIR OWN order or parcel');
    expect(prompt).toContain('Not a buyer complaining about a delivery');
  });
});

describe('ignore / unignore commands (Phase 5B)', () => {
  it('parse with any number format', () => {
    expect(parseAdminCommand('ignore 0300-1234567')).toEqual({ kind: 'ignore', number: '923001234567' });
    expect(parseAdminCommand('UNIGNORE +92 300 1234567')).toEqual({ kind: 'unignore', number: '923001234567' });
    expect(parseAdminCommand('ignore')).toEqual({ kind: 'bad_number', command: 'ignore' });
  });
});
