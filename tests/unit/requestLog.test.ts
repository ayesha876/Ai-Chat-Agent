import { describe, expect, it } from 'vitest';
import { describeWebhook, maskPhone } from '../../src/webhook/requestLog.js';

const payload = {
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          field: 'messages',
          value: {
            messages: [
              { from: '923001234567', id: 'wamid.1', type: 'text', text: { body: 'secret order details' } },
              { from: '923001234567', id: 'wamid.2', type: 'text', text: { body: 'more text' } },
              { from: '923339998877', id: 'wamid.3', type: 'image' },
            ],
            statuses: [{ id: 'wamid.0', status: 'delivered', recipient_id: '923001234567' }],
          },
        },
      ],
    },
  ],
};

describe('maskPhone', () => {
  it('keeps only the last 4 digits', () => {
    expect(maskPhone('923001234567')).toBe('****4567');
  });

  it('handles short and missing values', () => {
    expect(maskPhone('12')).toBe('****');
    expect(maskPhone(undefined)).toBe('?');
  });
});

describe('describeWebhook', () => {
  it('counts messages and statuses and masks the senders, once each', () => {
    expect(describeWebhook(payload)).toEqual({
      object: 'whatsapp_business_account',
      fields: ['messages'],
      messages: 3,
      statuses: 1,
      from: ['****4567', '****8877'],
    });
  });

  it('never includes message text or full numbers', () => {
    const line = JSON.stringify(describeWebhook(payload));
    expect(line).not.toContain('secret order details');
    expect(line).not.toContain('923001234567');
  });

  it('does not throw on a strange payload', () => {
    for (const odd of [null, 'text', 42, {}, { entry: 'x' }, { entry: [{ changes: [null, { value: 5 }] }] }]) {
      expect(() => describeWebhook(odd)).not.toThrow();
    }
    expect(describeWebhook({})).toEqual({ object: null, fields: [], messages: 0, statuses: 0, from: [] });
  });

  it('caps the sender list so a big batch keeps the log line short', () => {
    const many = {
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: { messages: Array.from({ length: 50 }, (_, i) => ({ from: `92300000${String(i).padStart(4, '0')}` })) },
            },
          ],
        },
      ],
    };
    const d = describeWebhook(many);
    expect(d.messages).toBe(50);
    expect(d.from).toHaveLength(10);
  });
});
