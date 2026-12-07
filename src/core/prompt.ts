/**
 * Builds the system prompt from prompts/sales_agent.md (never edited by code).
 * At load time only:
 *   [BRAND]                              -> BRAND_NAME from .env
 *   [loaded from knowledge/products.md]  -> contents of knowledge/products.md (minus <!-- comments -->,
 *                                           [TO FILL] / [CONFIRM] values replaced by UNKNOWN)
 * Loaded once and cached; restart the server after editing either file.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../config/env.js';
import { markUnknownInfo } from './knowledgeMarkers.js';

export const BRAND_PLACEHOLDER = '[BRAND]';
export const KNOWLEDGE_PLACEHOLDER = '[loaded from knowledge/products.md]';

export interface PromptSources {
  promptPath?: string;
  knowledgePath?: string;
  brandName?: string;
}

function readRequired(path: string, what: string): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${what} at ${path}: ${(err as Error).message}`);
  }
  if (!text.trim()) throw new Error(`${what} at ${path} is empty`);
  return text.replace(/^﻿/, ''); // strip a Windows BOM if the file was saved with one
}

export function buildSystemPrompt(sources: PromptSources = {}): string {
  const promptPath = sources.promptPath ?? resolve(process.cwd(), 'prompts', 'sales_agent.md');
  const knowledgePath = sources.knowledgePath ?? resolve(process.cwd(), 'knowledge', 'products.md');
  const brand = sources.brandName ?? env.BRAND_NAME;

  const template = readRequired(promptPath, 'system prompt');
  // HTML comments in the knowledge file are notes for humans (e.g. the DUMMY banner), not for the AI.
  // [TO FILL] / [CONFIRM] values are replaced by UNKNOWN so the AI can never state them.
  const knowledge = markUnknownInfo(
    readRequired(knowledgePath, 'knowledge file').replace(/<!--[\s\S]*?-->/g, '').trim(),
  );
  if (!knowledge) throw new Error(`knowledge file at ${knowledgePath} has no content outside comments`);

  if (!template.includes(KNOWLEDGE_PLACEHOLDER)) {
    throw new Error(`system prompt is missing the line "${KNOWLEDGE_PLACEHOLDER}"`);
  }
  // split/join replaces every occurrence and treats the text literally (no regex specials, no "$&").
  return template.split(BRAND_PLACEHOLDER).join(brand).split(KNOWLEDGE_PLACEHOLDER).join(knowledge);
}

let cached: string | undefined;

/** Cached system prompt. Call once at startup so a missing file fails fast. */
export function systemPrompt(): string {
  cached ??= buildSystemPrompt();
  return cached;
}
