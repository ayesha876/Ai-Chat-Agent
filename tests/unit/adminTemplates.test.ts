import { describe, expect, it } from 'vitest';
import { checkTemplate } from '../../src/admin/templates.js';

const base = { name: 'order_update', category: 'UTILITY', language: 'en', body: 'Your order is ready.' };

describe('create template form', () => {
  it('builds the Graph payload for a plain body', () => {
    expect(checkTemplate(base)).toEqual({
      ok: true,
      payload: {
        name: 'order_update',
        category: 'UTILITY',
        language: 'en',
        components: [{ type: 'BODY', text: 'Your order is ready.' }],
      },
    });
  });

  it('adds example values for variables', () => {
    const result = checkTemplate({ ...base, body: 'Hello {{1}}, order {{2}} is ready.', examples: ['Sara', '#12'] });
    expect(result).toMatchObject({
      ok: true,
      payload: { components: [{ type: 'BODY', example: { body_text: [['Sara', '#12']] } }] },
    });
  });

  it.each([
    [{ ...base, name: 'Order Update' }, 'lowercase'],
    [{ ...base, name: '' }, 'required'],
    [{ ...base, category: 'MARKETING' }, 'UTILITY'],
    [{ ...base, language: 'ur' }, 'en'],
    [{ ...base, body: '' }, 'required'],
    [{ ...base, body: 'x'.repeat(1025) }, '1024'],
    [{ ...base, body: 'Store alert: {{1}}' , examples: ['x'] }, 'start or end'],
    [{ ...base, body: '{{1}} is ready now', examples: ['x'] }, 'start or end'],
    [{ ...base, body: 'Hi {{2}} there' , examples: ['x'] }, 'without gaps'],
    [{ ...base, body: 'Hi {{1}} there' }, '1 needed, 0 given'],
    [{ ...base, examples: ['x'] }, 'only needed'],
  ])('refuses %j with a clear message', (input, words) => {
    const result = checkTemplate(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(words);
  });
});
