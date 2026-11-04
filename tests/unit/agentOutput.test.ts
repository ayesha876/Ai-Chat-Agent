import { describe, expect, it } from 'vitest';
import { parseAgentOutput } from '../../src/core/agentOutput.js';

const json = (o: unknown) => JSON.stringify(o);

describe('parseAgentOutput', () => {
  it('accepts a normal reply and drops empty handoff_reason / null order', () => {
    const r = parseAgentOutput(json({ reply: 'Ji, 1450 ka hai.', action: 'reply', handoff_reason: '', order: null }));
    expect(r).toEqual({ ok: true, decision: { reply: 'Ji, 1450 ka hai.', action: 'reply' } });
  });

  it('accepts output wrapped in a ```json fence', () => {
    const r = parseAgentOutput('```json\n{"reply":"Hi!","action":"reply"}\n```');
    expect(r.ok).toBe(true);
  });

  it('keeps the handoff reason, and defaults it when missing', () => {
    const a = parseAgentOutput(json({ reply: 'ek minute', action: 'handoff', handoff_reason: 'refund' }));
    const b = parseAgentOutput(json({ reply: 'ek minute', action: 'handoff' }));
    expect(a.ok && a.decision.handoffReason).toBe('refund');
    expect(b.ok && b.decision.handoffReason).toBe('unspecified');
  });

  it('order_complete keeps the order and requires one', () => {
    const order = { name: 'Ali', phone: '03001234567', city: 'Lahore', address: 'House 1', quantity: 2 };
    const good = parseAgentOutput(json({ reply: 'Order confirm!', action: 'order_complete', order }));
    expect(good.ok && good.decision.order).toEqual(order);
    expect(parseAgentOutput(json({ reply: 'Done', action: 'order_complete', order: {} })).ok).toBe(false);
    expect(parseAgentOutput(json({ reply: 'Done', action: 'order_complete' })).ok).toBe(false);
  });

  it.each([
    ['empty text', ''],
    ['plain text', 'Ji bilkul, price 1450 hai'],
    ['broken JSON', '{"reply": "hi", "action": '],
    ['a JSON array', '[1,2]'],
    ['missing reply', json({ action: 'reply' })],
    ['blank reply', json({ reply: '   ', action: 'reply' })],
    ['unknown action', json({ reply: 'hi', action: 'escalate' })],
    ['the template action copied literally', json({ reply: 'hi', action: 'reply | order_complete | handoff' })],
    ['order that is not an object', json({ reply: 'hi', action: 'reply', order: 'none' })],
    ['a huge reply', json({ reply: 'a'.repeat(1501), action: 'reply' })],
  ])('rejects %s', (_label, text) => {
    const r = parseAgentOutput(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });
});
