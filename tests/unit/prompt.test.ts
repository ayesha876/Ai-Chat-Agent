import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { markUnknownInfo } from '../../src/core/knowledgeMarkers.js';
import { BRAND_PLACEHOLDER, buildSystemPrompt } from '../../src/core/prompt.js';

const KNOWLEDGE_PLACEHOLDER = '[loaded from knowledge/products.md]';

const dir = mkdtempSync(join(tmpdir(), 'prompt-test-'));
function file(name: string, text: string): string {
  const p = join(dir, name);
  writeFileSync(p, text, 'utf8');
  return p;
}

describe('buildSystemPrompt', () => {
  it('uses the real prompt file unchanged except the two placeholders', () => {
    const raw = readFileSync(resolve('businesses/wood/prompt.md'), 'utf8');
    const built = buildSystemPrompt('wood', { brandName: 'Glow & Co $1' });

    expect(built).not.toContain(BRAND_PLACEHOLDER);
    expect(built).not.toContain(KNOWLEDGE_PLACEHOLDER);
    expect(built).toContain('You are the WhatsApp sales assistant for Glow & Co $1.');
    // The whole knowledge file (whatever catalog it holds) is inserted, minus HTML comments,
    // with [TO FILL] / [CONFIRM] values replaced by UNKNOWN.
    const knowledge = markUnknownInfo(
      readFileSync(resolve('businesses/wood/knowledge.md'), 'utf8')
        .replace(/^﻿/, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .trim(),
    );
    expect(knowledge.length).toBeGreaterThan(0);
    expect(built).toContain(knowledge);
    expect(built).not.toMatch(/\[(?:[A-Z ]*TO FILL|CONFIRM)/);
    // HTML comments (e.g. a DUMMY banner) are notes for humans and must not reach the AI.
    expect(built).not.toContain('<!--');
    // Everything before KNOWLEDGE is the original text with only [BRAND] replaced.
    const head = raw.slice(0, raw.indexOf(KNOWLEDGE_PLACEHOLDER)).split(BRAND_PLACEHOLDER).join('Glow & Co $1');
    expect(built.startsWith(head)).toBe(true);
  });

  it('defaults the brand to BRAND_NAME ("Test Store" when not set)', () => {
    expect(buildSystemPrompt('wood')).toContain('sales assistant for Test Store.');
  });

  it('builds the printing prompt from its own files only', () => {
    const built = buildSystemPrompt('printing');
    expect(built).toContain('sales assistant for Printing Services.');
    expect(built).toContain('# PRINTING SERVICES: KNOWLEDGE');
    expect(built).not.toContain('[loaded from');
    expect(built).not.toContain('P-09');
    expect(buildSystemPrompt('wood')).not.toContain('PRINTING SERVICES');
  });

  it('fails clearly when a file is missing, empty, or only comments', () => {
    const prompt = file('p.md', `Hi [BRAND]\nKNOWLEDGE\n${KNOWLEDGE_PLACEHOLDER}\n`);
    expect(() => buildSystemPrompt('wood', { promptPath: join(dir, 'nope.md') })).toThrow(/Could not read system prompt/);
    expect(() => buildSystemPrompt('wood', { promptPath: prompt, knowledgePath: file('e.md', '  \n') })).toThrow(/is empty/);
    expect(() => buildSystemPrompt('wood', { promptPath: prompt, knowledgePath: file('c.md', '<!-- only a note -->') })).toThrow(
      /no content outside comments/,
    );
  });

  it('fails when the prompt has no knowledge placeholder', () => {
    expect(() =>
      buildSystemPrompt('wood', { promptPath: file('nok.md', 'Hi [BRAND]'), knowledgePath: file('k.md', 'Price 100') }),
    ).toThrow(/missing the line/);
  });

  it('strips a BOM', () => {
    const p = file('bom.md', `﻿Hi [BRAND]\n${KNOWLEDGE_PLACEHOLDER}`);
    expect(buildSystemPrompt('wood', { promptPath: p, knowledgePath: file('k2.md', 'X'), brandName: 'B' })).toBe('Hi B\nX');
  });
});

describe('env: LLM provider config', () => {
  const base = { ...process.env };
  it('requires GEMINI_API_KEY when LLM_PROVIDER=free', () => {
    expect(() => parseEnv({ ...base, LLM_PROVIDER: 'free', GEMINI_API_KEY: '' })).toThrow(/GEMINI_API_KEY/);
    expect(parseEnv({ ...base, LLM_PROVIDER: 'free', GEMINI_API_KEY: 'x'.repeat(39) }).GEMINI_MODEL).toBe('gemini-3.6-flash');
  });
  it('does not need a key for the mock', () => {
    expect(parseEnv({ ...base, LLM_PROVIDER: 'mock', GEMINI_API_KEY: '' }).BRAND_NAME).toBe('Test Store');
  });
});
