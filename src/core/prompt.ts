/**
 * Builds a business's system prompt from businesses/<id>/prompt.md (never edited by code).
 * At load time only:
 *   [BRAND]               -> the business's brand_name (rules.yaml) or BRAND_NAME from .env
 *   [loaded from <file>]  -> contents of businesses/<id>/knowledge.md (minus <!-- comments -->,
 *                            [TO FILL] / [CONFIRM] values replaced by UNKNOWN)
 * Only the routed business's prompt is ever sent. Loaded once and cached; restart the server after editing.
 */
import { readFileSync } from 'node:fs';
import { BUSINESS_IDS, type BusinessId } from '../business/ids.js';
import { businesses } from '../business/registry.js';
import { markUnknownInfo } from './knowledgeMarkers.js';

export const BRAND_PLACEHOLDER = '[BRAND]';
/** e.g. "[loaded from businesses/printing/knowledge.md]"; the file named in it is only a note for people. */
const KNOWLEDGE_PLACEHOLDER_RE = /\[loaded from [\w./-]+\]/g;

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

export function buildSystemPrompt(id: BusinessId, sources: PromptSources = {}): string {
  const business = businesses[id];
  const promptPath = sources.promptPath ?? business.promptPath;
  const knowledgePath = sources.knowledgePath ?? business.knowledgePath;
  const brand = sources.brandName ?? business.brandName;

  const template = readRequired(promptPath, 'system prompt');
  // HTML comments in the knowledge file are notes for humans (e.g. the DUMMY banner), not for the AI.
  // [TO FILL] / [CONFIRM] values are replaced by UNKNOWN so the AI can never state them.
  const knowledge = markUnknownInfo(
    readRequired(knowledgePath, 'knowledge file').replace(/<!--[\s\S]*?-->/g, '').trim(),
  );
  if (!knowledge) throw new Error(`knowledge file at ${knowledgePath} has no content outside comments`);

  if (template.search(KNOWLEDGE_PLACEHOLDER_RE) === -1) {
    throw new Error(`system prompt at ${promptPath} is missing the line "[loaded from ...]"`);
  }
  // Replacer functions insert the text literally (no "$&" specials).
  return template.replaceAll(BRAND_PLACEHOLDER, () => brand).replace(KNOWLEDGE_PLACEHOLDER_RE, () => knowledge);
}

const cache = new Map<BusinessId, string>();

/** Cached system prompt of one business. */
export function systemPrompt(id: BusinessId): string {
  const built = cache.get(id) ?? buildSystemPrompt(id);
  cache.set(id, built);
  return built;
}

/** Builds every business's prompt at startup, so a broken file fails fast. */
export function loadSystemPrompts(): void {
  BUSINESS_IDS.forEach((id) => systemPrompt(id));
}
