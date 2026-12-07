import { describe, expect, it, vi } from 'vitest';
import {
  TEMPLATE_PARAM_MAX_CHARS,
  WhatsAppAlertProvider,
  formatHandoffAlert,
  toTemplateParam,
} from '../../src/adapters/alerts/whatsapp.js';
import { GraphApiError } from '../../src/adapters/messaging/graphClient.js';
import type { MessagingProvider } from '../../src/adapters/messaging/types.js';

const OWNER = '923007654321';
const NOW = new Date('2026-12-02T12:00:00Z');
const HOUR = 3_600_000;

function fakeMessaging(overrides: Partial<MessagingProvider> = {}) {
  return {
    sendText: vi.fn(async () => ({ wamid: 'wamid.TEXT' })),
    sendTemplate: vi.fn(async () => ({ wamid: 'wamid.TPL' })),
    markReadWithTyping: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeProvider(lastOwnerMessageAt: Date | null, messaging = fakeMessaging()) {
  const provider = new WhatsAppAlertProvider({
    messaging,
    ownerNumber: OWNER,
    templateName: 'owner_alert',
    templateLanguage: 'en',
    safetyMinutes: 5,
    lastOwnerMessageAt: async () => lastOwnerMessageAt,
    now: () => NOW,
  });
  return { provider, messaging };
}

describe('WhatsAppAlertProvider', () => {
  it('sends a plain text when the owner wrote in the last 24 hours (free)', async () => {
    const { provider, messaging } = makeProvider(new Date(NOW.getTime() - 2 * HOUR));
    await provider.sendText('Order adhoora hai');
    expect(messaging.sendText).toHaveBeenCalledWith(OWNER, 'Order adhoora hai');
    expect(messaging.sendTemplate).not.toHaveBeenCalled();
  });

  it('sends the approved template when the owner has not written for 24 hours', async () => {
    const { provider, messaging } = makeProvider(new Date(NOW.getTime() - 25 * HOUR));
    await provider.sendText('Order adhoora hai');
    expect(messaging.sendText).not.toHaveBeenCalled();
    expect(messaging.sendTemplate).toHaveBeenCalledWith(OWNER, 'owner_alert', 'en', ['Order adhoora hai']);
  });

  it('sends the template when the owner never wrote', async () => {
    const { provider, messaging } = makeProvider(null);
    await provider.sendText('hello');
    expect(messaging.sendTemplate).toHaveBeenCalledOnce();
    expect(messaging.sendText).not.toHaveBeenCalled();
  });

  it('closes the window a few minutes early (safety margin)', async () => {
    const { provider, messaging } = makeProvider(new Date(NOW.getTime() - 24 * HOUR + 3 * 60_000));
    await provider.sendText('hello');
    expect(messaging.sendTemplate).toHaveBeenCalledOnce();
  });

  it('falls back to the template when Meta says the window is closed (131047)', async () => {
    const messaging = fakeMessaging({
      sendText: vi.fn(async () => {
        throw new GraphApiError('Re-engagement message', 400, 131047);
      }),
    });
    const { provider } = makeProvider(new Date(NOW.getTime() - HOUR), messaging);
    await provider.sendText('hello');
    expect(messaging.sendTemplate).toHaveBeenCalledWith(OWNER, 'owner_alert', 'en', ['hello']);
  });

  it('throws other send errors so the caller can retry', async () => {
    const messaging = fakeMessaging({
      sendText: vi.fn(async () => {
        throw new GraphApiError('Server error', 500, 131000);
      }),
    });
    const { provider } = makeProvider(new Date(NOW.getTime() - HOUR), messaging);
    await expect(provider.sendText('hello')).rejects.toThrow('Server error');
    expect(messaging.sendTemplate).not.toHaveBeenCalled();
  });

  it('throws when the template send fails too', async () => {
    const messaging = fakeMessaging({
      sendTemplate: vi.fn(async () => {
        throw new GraphApiError('Template name does not exist', 404, 132001);
      }),
    });
    const { provider } = makeProvider(null, messaging);
    await expect(provider.sendText('hello')).rejects.toThrow('Template name does not exist');
  });

  it('sends a handoff alert as readable text', async () => {
    const { provider, messaging } = makeProvider(new Date(NOW.getTime() - HOUR));
    await provider.sendHandoffAlert({
      customerName: 'Sana',
      phone: '923337654321',
      source: 'ad_facebook',
      reason: 'Refund request',
      summary: 'Customer wants a refund',
    });
    const text = vi.mocked(messaging.sendText).mock.calls[0]?.[1] as string;
    expect(text).toContain('Sana (923337654321)');
    expect(text).toContain('Refund request');
    expect(text).toContain('Customer wants a refund');
  });
});

describe('formatHandoffAlert', () => {
  it('uses only the phone when the name is unknown', () => {
    const text = formatHandoffAlert({ phone: '923001112223', source: 'organic', reason: 'r', summary: 's' });
    expect(text).toContain('923001112223');
    expect(text).not.toContain('undefined');
  });
});

describe('toTemplateParam', () => {
  it('removes newlines and tabs and collapses spaces (Meta rejects them in template params)', () => {
    expect(toTemplateParam('a\nb\t c     d')).toBe('a | b c d');
  });

  it('cuts very long text', () => {
    const out = toTemplateParam('x'.repeat(5000));
    expect(out.length).toBeLessThanOrEqual(TEMPLATE_PARAM_MAX_CHARS);
    expect(out.endsWith('...')).toBe(true);
  });

  it('never sends an empty parameter', () => {
    expect(toTemplateParam('   ')).toBe('-');
  });
});
