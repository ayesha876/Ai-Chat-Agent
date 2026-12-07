/**
 * Phase 9 WhatsApp owner alerts against the real DB ("test" schema) and the fake Graph API:
 * the owner's 24h window comes from their last admin command (admin_commands.created_at).
 */
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import { WhatsAppAlertProvider } from '../../src/adapters/alerts/whatsapp.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { pool } from '../../src/db/pool.js';
import * as adminCommands from '../../src/db/repos/adminCommands.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, setup } from './helpers.js';

const OWNER = env.OWNER_ADMIN_NUMBER;
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let alerts: WhatsAppAlertProvider;

const toOwner = () => graph.outbound.filter((o) => o.to === OWNER);
const templateName = (payload: Record<string, unknown>) => (payload.template as { name?: string } | undefined)?.name;

async function ownerSendsCommand(body: string): Promise<void> {
  const res = await postSigned(app, P.customerText(ids, { from: OWNER, name: 'Owner', body }));
  expect(res.status).toBe(200);
  await drainBackground();
}

beforeAll(async () => {
  ({ graph } = await setup());
  adapters = createAdapters();
  app = createApp(adapters);
  alerts = new WhatsAppAlertProvider({
    messaging: adapters.messaging,
    ownerNumber: OWNER,
    templateName: 'owner_alert',
    templateLanguage: 'en',
    safetyMinutes: 5,
    lastOwnerMessageAt: () => adminCommands.lastReceivedAt(),
  });
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(async () => {
  await q('DELETE FROM admin_commands');
  graph.reset();
});

describe('WhatsApp owner alerts', () => {
  it('owner never wrote: the alert goes as the approved template', async () => {
    expect(await adminCommands.lastReceivedAt()).toBeNull();
    await alerts.sendText('Order adhoora hai');
    const sent = toOwner();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe('template');
    expect(templateName(sent[0]?.payload ?? {})).toBe('owner_alert');
  });

  it('owner sent a command just now: the alert is a plain (free) text', async () => {
    await ownerSendsCommand('help');
    graph.reset(); // drop the reply to "help"
    await alerts.sendText('Order adhoora hai');
    const sent = toOwner();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe('text');
    expect(sent[0]?.body).toBe('Order adhoora hai');
  });

  it("owner's last command was 25 hours ago: template", async () => {
    await ownerSendsCommand('help');
    await q("UPDATE admin_commands SET created_at = now() - interval '25 hours'");
    graph.reset();
    await alerts.sendText('hello');
    expect(toOwner().map((o) => o.kind)).toEqual(['template']);
  });

  it('Meta says the window is closed (131047): falls back to the template', async () => {
    await ownerSendsCommand('help');
    graph.reset();
    graph.failNext(1, 400, 'send', 131047);
    await alerts.sendText('hello');
    expect(toOwner().map((o) => o.kind)).toEqual(['template']);
  });

  it('a handoff alert reaches the owner with the customer and the reason', async () => {
    await ownerSendsCommand('help');
    graph.reset();
    await alerts.sendHandoffAlert({
      customerName: 'Sana',
      phone: '923337654321',
      source: 'organic',
      reason: 'Refund request',
      summary: 'paise wapas chahiye',
    });
    const body = toOwner()[0]?.body ?? '';
    expect(body).toContain('Sana (923337654321)');
    expect(body).toContain('Refund request');
  });
});
