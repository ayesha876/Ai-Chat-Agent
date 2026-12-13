import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Business, allBusinesses, businesses, loadBusinesses } from '../../src/business/registry.js';
import { businessForAd, businessForText, clearlyNamed } from '../../src/business/routing.js';
import { rules } from '../../src/config/rules.js';
import { parseAdminCommand } from '../../src/core/adminCommands.js';

/** A copy of businesses/ with one file changed. */
function configWith(file: string, change: (text: string) => string): string {
  const root = mkdtempSync(join(tmpdir(), 'businesses-'));
  cpSync(resolve('businesses'), root, { recursive: true });
  const path = join(root, file);
  writeFileSync(path, change(readFileSync(path, 'utf8')), 'utf8');
  return root;
}

describe('business registry', () => {
  it('loads both businesses from businesses/', () => {
    expect(businesses.wood).toMatchObject({ brandName: 'Test Store', aiEnabled: true });
    expect(businesses.wood.requiredFields).toEqual(['name', 'phone', 'city', 'address', 'quantity']);
    // Printing stays with the owner until its agent is built and tested (P3).
    expect(businesses.printing).toMatchObject({ brandName: 'Printing Services', aiEnabled: false });
  });

  it('refuses an invalid config and names the file and field', () => {
    const typo = configWith('printing/rules.yaml', (t) => t.replace('ai_enabled: false', 'ai_enabled: maybe'));
    expect(() => loadBusinesses(typo)).toThrow(/printing.rules\.yaml[\s\S]*ai_enabled/);
    const unknown = configWith('wood/rules.yaml', (t) => `${t}\nprices: 5\n`);
    expect(() => loadBusinesses(unknown)).toThrow(/wood.rules\.yaml[\s\S]*prices/);
    const badAd = configWith('wood/ads.yaml', () => 'ad_ids: ["my ad"]');
    expect(() => loadBusinesses(badAd)).toThrow(/wood.ads\.yaml[\s\S]*digits only/);
  });

  it('refuses a missing or empty prompt / knowledge file', () => {
    expect(() => loadBusinesses(configWith('printing/knowledge.md', () => '  \n'))).toThrow(/knowledge\.md is empty/);
    expect(() => loadBusinesses(join(tmpdir(), 'no-such-dir'))).toThrow(/Could not read/);
  });

  it('refuses a keyword or an ad that belongs to both businesses', () => {
    const word = configWith('printing/rules.yaml', (t) => t.replace('    - dtf\n', '    - dtf\n    - Tray\n'));
    expect(() => loadBusinesses(word)).toThrow(/keyword "tray" is used by both wood and printing/);
    const ad = configWith('wood/ads.yaml', () => 'ad_ids: ["12345678"]');
    writeFileSync(join(ad, 'printing/ads.yaml'), 'ad_ids: ["12345678"]', 'utf8');
    expect(() => loadBusinesses(ad)).toThrow(/ad "12345678" is used by both/);
  });
});

describe('free routing', () => {
  it.each([
    ['DTF printing ka rate?', 'printing'],
    ['10 shirts chahiye', 'printing'],
    ['mug par photo lagani hai', 'printing'],
    ['visiting card banwane hain', 'printing'],
    ['printing', 'printing'],
    ['شرٹ پر پرنٹنگ', 'printing'],
    ['K-12 kitne ka hai?', 'wood'],
    ['wooden items', 'wood'],
    ['dry fruit box dikhayen', 'wood'],
    ['basket available?', 'wood'],
    // A clear wood word wins over weak printing words: printed trays are wood products.
    ['tray par logo print ho sakta hai?', 'wood'],
  ])('"%s" -> %s', (text, expected) => {
    expect(businessForText([text])).toBe(expected);
  });

  it.each(['assalam o alaikum', 'price kya hai?', 'tray aur shirt dono chahiye', 'masala box aur card', 'shirtless'])(
    '"%s" is not decided by keywords',
    (text) => {
      expect(businessForText([text])).toBeNull();
    },
  );

  it('weak words never count as clearly naming a business ("card payment", "printed tray")', () => {
    expect(clearlyNamed(['card se payment ho jayegi? bottle bhi hai'])).toEqual([]);
    expect(clearlyNamed(['shirt par DTF'])).toEqual(['printing']);
    expect(clearlyNamed(['P-09 aur mug'])).toEqual(['wood', 'printing']);
  });

  it('every wood product title that names a business names wood', () => {
    const titles = readFileSync(resolve('businesses/wood/knowledge.md'), 'utf8').match(/^### .+$/gm) ?? [];
    expect(titles.length).toBeGreaterThan(20);
    expect(titles.filter((t) => businessForText([t]) === 'printing')).toEqual([]);
  });

  it('routes by ad id', () => {
    const list: Business[] = allBusinesses.map((b) => ({ ...b, adIds: new Set(b.id === 'printing' ? ['777'] : ['555']) }));
    expect(businessForAd('777', list)).toBe('printing');
    expect(businessForAd('555', list)).toBe('wood');
    expect(businessForAd('999', list)).toBeNull();
    expect(businessForAd(undefined, list)).toBeNull();
  });

  it('each language of the question can be answered with its own words', () => {
    expect(Object.values(rules.routing.question).every((q) => /[?؟]$/.test(q))).toBe(true);
    expect(['wooden items', 'wooden', 'لکڑی'].map((a) => businessForText([a]))).toEqual(['wood', 'wood', 'wood']);
    expect(['printing', 'Printing!', 'پرنٹنگ'].map((a) => businessForText([a]))).toEqual(['printing', 'printing', 'printing']);
  });
});

describe('switch command', () => {
  it('parses the number in any format and the business', () => {
    expect(parseAdminCommand('switch 0300-1234567 printing')).toEqual({ kind: 'switch', number: '923001234567', business: 'printing' });
    expect(parseAdminCommand('SWITCH +92 300 1234567 Wood')).toEqual({ kind: 'switch', number: '923001234567', business: 'wood' });
  });
  it('explains what is missing', () => {
    expect(parseAdminCommand('switch 03001234567')).toEqual({ kind: 'bad_business' });
    expect(parseAdminCommand('switch 03001234567 shoes')).toEqual({ kind: 'bad_business' });
    expect(parseAdminCommand('switch printing')).toEqual({ kind: 'bad_number', command: 'switch' });
  });
});

/**
 * Every repository function that touches a business table must handle business_id. A function that
 * is safe without it must be listed here with the reason, so a new query cannot forget it silently.
 */
const ONE_CHAT = 'works on one chat or message by its unique key';
const ALL_CHATS = 'system-wide on purpose: the owner or a worker handles every business';
const NO_FILTER_NEEDED: Readonly<Record<string, string>> = {
  'conversations.upsertOnCustomerMessage': ONE_CHAT,
  'conversations.ensure': ONE_CHAT,
  'conversations.findByWaId': ONE_CHAT,
  'conversations.findById': ONE_CHAT,
  'conversations.markBusinessAsked': ONE_CHAT,
  'conversations.setReferral': ONE_CHAT,
  'conversations.setTikTokSource': ONE_CHAT,
  'conversations.releaseAbandonedDraft': ONE_CHAT,
  'conversations.setFreeWindowExpiry': ONE_CHAT,
  'conversations.setMode': ONE_CHAT,
  'conversations.handOffIfAi': ONE_CHAT,
  'conversations.returnToAiIfQuiet': ONE_CHAT,
  'conversations.getOrderDraft': ONE_CHAT,
  'conversations.setOrderDraft': ONE_CHAT,
  'conversations.touchOwnerMessage': ONE_CHAT,
  'conversations.forceMode': ONE_CHAT,
  'conversations.findAutoReturnDue': ALL_CHATS,
  'conversations.listOwnerChats': ALL_CHATS,
  'messages.lastUnansweredCustomerWamid': ONE_CHAT,
  'messages.applyStatus': ONE_CHAT,
  'messages.markOverLimit': ONE_CHAT,
  'messages.hasAiMessage': ONE_CHAT,
  'eventLog.hasRecentEvent': 'one chat, or the rate limit that both businesses share',
  'llmUsage.callsToday': ONE_CHAT,
  'llmUsage.tokensToday': 'the daily token limit is shared by both businesses',
  'retention.deleteOldText': ALL_CHATS,
  'messageCosts.groupedSince': "Meta's costs are per phone number, shared by both businesses",
  'messageCosts.serviceCountThisMonth': "Meta's free tier is per phone number, shared by both businesses",
  'orders.duePending': ALL_CHATS,
  'orders.markWritten': ONE_CHAT,
  'orders.markAlerted': ONE_CHAT,
  'orders.recordFailure': ONE_CHAT,
  'orders.lastCompletedAt': ONE_CHAT,
};

describe('repository queries carry business_id', () => {
  const TABLE_RE = /\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:conversations|messages|event_log|message_costs|orders|llm_usage)\b/;
  const dir = resolve('src/db/repos');
  const functions = readdirSync(dir).flatMap((file) =>
    readFileSync(join(dir, file), 'utf8')
      .split(/^(?=export async function )/m)
      .filter((part) => part.startsWith('export async function ') && TABLE_RE.test(part))
      .map((body) => ({ name: `${file.replace('.ts', '')}.${/function (\w+)/.exec(body)?.[1]}`, hasBusinessId: /\bbusiness_id\b/.test(body) })),
  );

  it('no query on a business table misses business_id without a documented reason', () => {
    expect(functions.length).toBeGreaterThan(20);
    expect(functions.filter((f) => !f.hasBusinessId && !(f.name in NO_FILTER_NEEDED)).map((f) => f.name)).toEqual([]);
  });

  it('the list of exceptions has no outdated entries', () => {
    const without = new Set(functions.filter((f) => !f.hasBusinessId).map((f) => f.name));
    expect(Object.keys(NO_FILTER_NEEDED).filter((name) => !without.has(name))).toEqual([]);
  });
});
