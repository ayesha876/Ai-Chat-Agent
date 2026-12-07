import { describe, expect, it } from 'vitest';
import * as P from '../../simulator/payloads.js';
import { parseWebhook, webhookFields } from '../../src/webhook/parse.js';
import type { CustomerMessageEvent, HistoryEvent, OwnerEchoEvent, StatusEvent } from '../../src/webhook/types.js';

const ids: P.BusinessIds = { wabaId: '200', phoneNumberId: '100', businessNumber: '923000000000' };

describe('parseWebhook', () => {
  it('parses a customer text with profile name and timestamp', () => {
    const { events, problems } = parseWebhook(
      P.customerText(ids, { from: '923001234567', name: 'Ali', body: 'price?', wamid: 'wamid.A', timestamp: '1750000000' }),
    );
    expect(problems).toEqual([]);
    const e = events[0] as CustomerMessageEvent;
    expect(e).toMatchObject({ kind: 'customer_message', from: '923001234567', profileName: 'Ali', text: 'price?', type: 'text', wamid: 'wamid.A' });
    expect(e.timestamp.toISOString()).toBe('2025-06-15T15:06:40.000Z');
    expect(e.referral).toBeUndefined();
  });

  it('keeps the full Click-to-WhatsApp referral object', () => {
    const referral = P.fbAdReferral('AD-1', 'Winter Sale');
    const { events } = parseWebhook(P.customerText(ids, { from: '923001234567', name: 'Ali', body: 'info', referral }));
    const e = events[0] as CustomerMessageEvent;
    expect(e.referral).toMatchObject({ source_id: 'AD-1', headline: 'Winter Sale', source_type: 'ad', ctwa_clid: referral.ctwa_clid });
  });

  it('parses voice note with voice=true, and image/video captions', () => {
    const voice = parseWebhook(P.customerMedia(ids, { from: '92300', name: 'A', kind: 'audio', voice: true })).events[0] as CustomerMessageEvent;
    expect(voice.type).toBe('audio');
    expect(voice.media?.voice).toBe(true);
    expect(voice.media?.mimeType).toContain('audio/ogg');

    const image = parseWebhook(P.customerMedia(ids, { from: '92300', name: 'A', kind: 'image', caption: 'yeh wala' })).events[0] as CustomerMessageEvent;
    expect(image).toMatchObject({ type: 'image', text: 'yeh wala' });
    expect(image.media?.voice).toBeUndefined();

    const video = parseWebhook(P.customerMedia(ids, { from: '92300', name: 'A', kind: 'video' })).events[0] as CustomerMessageEvent;
    expect(video.type).toBe('video');
    expect(video.media?.id).toBeTruthy();
  });

  it('parses an owner echo (from = business, to = customer)', () => {
    const { events } = parseWebhook(P.ownerEcho(ids, { to: '923001234567', body: 'Ji bhai', wamid: 'wamid.E' }));
    expect(events[0] as OwnerEchoEvent).toMatchObject({ kind: 'owner_echo', to: '923001234567', text: 'Ji bhai', wamid: 'wamid.E' });
  });

  it('parses status with pricing', () => {
    const pricing: P.PricingInput = { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_entry_point' };
    const { events } = parseWebhook(P.statusUpdate(ids, { wamid: 'wamid.S', status: 'sent', recipient: '92300', pricing }));
    expect(events[0] as StatusEvent).toMatchObject({ kind: 'status', wamid: 'wamid.S', status: 'sent', pricing });
  });

  it('parses the free entry point conversation (expiry) from a sent status', () => {
    const pricing: P.PricingInput = { billable: false, pricing_model: 'PMP', category: 'referral_conversion', type: 'free_entry_point' };
    const conversation = { id: 'conv-1', expiresAt: new Date('2026-11-12T10:00:00Z'), originType: 'referral_conversion' };
    const { events } = parseWebhook(
      P.statusUpdate(ids, { wamid: 'wamid.FEP', status: 'sent', recipient: '92300', pricing, conversation }),
    );
    expect((events[0] as StatusEvent).conversation).toEqual({
      expiresAt: new Date('2026-11-12T10:00:00Z'),
      originType: 'referral_conversion',
    });
  });

  it('parses failed status with errors', () => {
    const { events } = parseWebhook(P.statusUpdate(ids, { wamid: 'wamid.F', status: 'failed', recipient: '92300' }));
    expect((events[0] as StatusEvent).errors?.length).toBe(1);
  });

  it('parses history threads and declined history', () => {
    const hist = parseWebhook(
      P.historySync(ids, [{ customer: '92300', messages: [{ fromCustomer: true, body: 'hi' }, { fromCustomer: false, body: 'hello' }] }]),
    ).events[0] as HistoryEvent;
    expect(hist.kind).toBe('history');
    expect(hist.threads[0]?.messages.map((m) => m.from)).toEqual(['92300', '923000000000']);

    expect(parseWebhook(P.historyDeclined(ids)).events[0]).toMatchObject({ kind: 'history_error' });
  });

  it('passes through account update and unknown fields; an empty contact sync gives no event', () => {
    const make = (field: string) => ({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field, value: {} }] }] });
    expect(parseWebhook(make('smb_app_state_sync')).events).toEqual([]);
    expect(parseWebhook(make('account_update')).events[0]?.kind).toBe('account_update');
    expect(parseWebhook(make('something_new')).events[0]).toMatchObject({ kind: 'unknown', field: 'something_new' });
  });

  it('parses a contact sync (Meta smb_app_state_sync shape): add with name, remove, skips username-only', () => {
    const payload = P.contactSync(ids, [
      { phone: '923004445566', action: 'add', name: 'Ammi Jaan' },
      { phone: '923007778899', action: 'remove' },
    ]) as { entry: { changes: { value: { state_sync: unknown[] } }[] }[] };
    // A user who adopted a username has no phone_number: skipped.
    payload.entry[0]!.changes[0]!.value.state_sync.push({ type: 'contact', contact: { user_id: 'US.1' }, action: 'add' });
    const { events, problems } = parseWebhook(payload);
    expect(problems).toEqual([]);
    expect(events).toEqual([
      {
        kind: 'contact_sync',
        contacts: [
          { waId: '923004445566', action: 'add', name: 'Ammi Jaan' },
          { waId: '923007778899', action: 'remove' },
        ],
      },
    ]);
  });

  it('marks a message sent in a WhatsApp group with its group id', () => {
    const { events } = parseWebhook(P.customerText(ids, { from: '92301', name: 'A', body: 'hi sab', groupId: 'G1' }));
    expect((events[0] as CustomerMessageEvent).groupId).toBe('G1');
    const plain = parseWebhook(P.customerText(ids, { from: '92301', name: 'A', body: 'hi' }));
    expect((plain.events[0] as CustomerMessageEvent).groupId).toBeUndefined();
  });

  it('handles batched payloads (multiple entries and changes)', () => {
    const a = P.customerText(ids, { from: '92301', name: 'A', body: 'one' }) as { entry: unknown[] };
    const b = P.customerText(ids, { from: '92302', name: 'B', body: 'two' }) as { entry: unknown[] };
    const batched = { object: 'whatsapp_business_account', entry: [...a.entry, ...b.entry] };
    expect(parseWebhook(batched).events.map((e) => (e as CustomerMessageEvent).from)).toEqual(['92301', '92302']);
  });

  it('skips malformed items but keeps valid ones in the same batch', () => {
    const good = P.customerText(ids, { from: '92301', name: 'A', body: 'ok' }) as {
      entry: { changes: { value: { messages: unknown[] } }[] }[];
    };
    good.entry[0]!.changes[0]!.value.messages.push({ id: 'x' }); // missing timestamp/type/from
    const { events, problems } = parseWebhook(good);
    expect(events).toHaveLength(1);
    expect(problems).toEqual(['skipped malformed customer message']);
  });

  it('rejects payloads that are not WhatsApp business webhooks', () => {
    expect(parseWebhook({ object: 'page', entry: [] }).events).toEqual([]);
    expect(parseWebhook(null).problems).toEqual(['not a whatsapp_business_account webhook']);
  });

  it('lists webhook fields for the raw log', () => {
    expect(webhookFields(P.ownerEcho(ids, { to: '92300', body: 'x' }))).toEqual(['smb_message_echoes']);
    expect(webhookFields('junk')).toEqual([]);
  });
});
