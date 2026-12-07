import { describe, expect, it } from 'vitest';
import { UNKNOWN, markUnknownInfo } from '../../src/core/knowledgeMarkers.js';

const one = (line: string) => markUnknownInfo(line);

describe('markUnknownInfo ([TO FILL] / [CONFIRM] lines in knowledge/products.md)', () => {
  it('a value that is only [TO FILL] becomes UNKNOWN', () => {
    expect(one('- Working hours (owner available): [TO FILL]')).toBe(`- Working hours (owner available): ${UNKNOWN}`);
    expect(one('- Can bot give any extra discount? [TO FILL: no / max X%]')).toBe(
      `- Can bot give any extra discount? ${UNKNOWN}`,
    );
  });

  it('a [CONFIRM] value is hidden, so the number is never shown to the AI', () => {
    const out = one('- SET: 3100 [CONFIRM: pieces add up to 2100]');
    expect(out).toBe(`- SET: ${UNKNOWN}`);
    expect(out).not.toContain('3100');
    expect(out).not.toContain('2100');
    expect(one('- Remaining 70%: [CONFIRM: paid on delivery (COD) or before dispatch]')).toBe(`- Remaining 70%: ${UNKNOWN}`);
  });

  it('a [CONFIRM] sentence without a label is replaced completely', () => {
    const out = one('- Free delivery on orders of 10 cartons or more. [CONFIRM: how many pieces in one carton]');
    expect(out).not.toMatch(/10 cartons|carton/);
    expect(out).toContain(UNKNOWN);
  });

  it('known info followed by a [TO FILL: note] is kept; only the note becomes unknown', () => {
    const out = one('- Delivery time: Lahore same day or next day. Karachi 3 to 4 days. [TO FILL: other cities]');
    expect(out).toBe(`- Delivery time: Lahore same day or next day. Karachi 3 to 4 days. (other cities: ${UNKNOWN})`);
  });

  it('a [TO FILL] inside the label hides the whole line value', () => {
    const out = one('- Size: [TO FILL]: 2200');
    expect(out).toBe(`- Size: ${UNKNOWN}`);
    expect(out).not.toContain('2200');
  });

  it('a heading with [CONFIRM] or [NAME TO FILL] keeps only the code, so prices below still work', () => {
    expect(one('### K-15 Mahogany - Round Dry Fruit Tray [CONFIRM: same website name as K-13]')).toBe(
      '### K-15 (name not confirmed: call it only by its code)',
    );
    expect(one('### P-35 [NAME TO FILL] (gift bag style box)')).toBe('### P-35 (name not confirmed: call it only by its code)');
  });

  it('the PKR and inches lines are kept as facts (marker removed)', () => {
    expect(one('- All prices are in PKR. [CONFIRM]')).toBe('- All prices are in PKR.');
    expect(one('- All sizes are in inches (L x W x H) unless written as cm. [CONFIRM]')).toBe(
      '- All sizes are in inches (L x W x H) unless written as cm.',
    );
  });

  it('a line that is only a placeholder becomes UNKNOWN', () => {
    expect(one('[TO FILL: 3 to 5 good past chats]')).toBe(UNKNOWN);
    expect(one('Q: [TO FILL]')).toBe(`Q: ${UNKNOWN}`);
  });

  it('lines without markers are unchanged, and no marker survives', () => {
    const text = ['# DELIVERY', '- Courier: PostEx or TCS', '- 18x18: 2100', '- Working hours: [TO FILL]'].join('\n');
    const out = markUnknownInfo(text);
    expect(out.split('\n').slice(0, 3)).toEqual(['# DELIVERY', '- Courier: PostEx or TCS', '- 18x18: 2100']);
    expect(out).not.toMatch(/TO FILL|CONFIRM/);
  });
});
