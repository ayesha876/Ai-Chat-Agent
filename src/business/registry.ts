/**
 * Loads and validates every business in businesses/<id>/ once at startup (rules.yaml, ads.yaml,
 * and that prompt.md / knowledge.md exist). An invalid config stops the app with a clear error.
 * Shared rules (debounce, handoff rules, admin, cost...) stay in /rules.yaml (config/rules.ts).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { env } from '../config/env.js';
import { handoffRulesSchema } from '../config/rules.js';
import { BUSINESS_IDS, type BusinessId } from './ids.js';

const keywords = z.array(z.string().trim().min(2)).max(200);

const businessRulesSchema = z.strictObject({
  brand_name: z.string().trim().min(1).nullable(),
  ai_enabled: z.boolean(),
  routing: z.strictObject({
    uses_product_codes: z.boolean(),
    strong_keywords: keywords.min(1),
    weak_keywords: keywords,
  }),
  order: z.strictObject({
    required_fields: z.array(z.enum(['name', 'phone', 'city', 'address', 'quantity', 'product'])).min(1),
    high_value_pkr: z.number().int().positive().optional(),
    delivery_cities: z.array(z.string().trim().min(2)).min(1).optional(),
  }),
  handoff: z
    .strictObject({
      bulk_min_qty: z.number().int().min(2),
      media: z.array(z.enum(['image', 'video', 'document', 'audio'])),
      rules: handoffRulesSchema,
    })
    .optional(),
});

const adId = z.string().regex(/^\d{5,30}$/, 'an ad ID: digits only, in quotes');
const adsSchema = z.strictObject({
  ad_ids: z.array(adId).max(1000),
  ad_details: z
    .record(adId, z.strictObject({ product: z.string().trim().min(1).max(200), offer: z.string().trim().min(1).max(300).optional() }))
    .default({}),
});

/** What an ad shows; told to the AI. */
export interface AdDetails {
  product: string;
  offer?: string;
}

export interface BusinessHandoff {
  /** Orders of this many pieces or more go to the owner, without a price. */
  bulkMinQty: number;
  media: readonly ('image' | 'video' | 'document' | 'audio')[];
  rules: z.infer<typeof handoffRulesSchema>;
}

export interface Business {
  id: BusinessId;
  brandName: string;
  aiEnabled: boolean;
  routing: { usesProductCodes: boolean; strongKeywords: readonly string[]; weakKeywords: readonly string[] };
  requiredFields: z.infer<typeof businessRulesSchema>['order']['required_fields'];
  /** Handoff rules on top of the shared ones; null = none. */
  handoff: BusinessHandoff | null;
  /** Orders above this go to the owner; null = no limit. */
  highValuePkr: number | null;
  /** Cities with a known delivery time; null = not checked. */
  deliveryCities: readonly string[] | null;
  adIds: ReadonlySet<string>;
  adDetails: Readonly<Record<string, AdDetails>>;
  promptPath: string;
  knowledgePath: string;
}

function readText(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${path}: ${(err as Error).message}`);
  }
  if (!text.trim()) throw new Error(`${path} is empty`);
  return text;
}

export function readYaml<T>(path: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = parse(readText(path));
  } catch (err) {
    throw new Error(`Invalid ${path}: ${(err as Error).message}`);
  }
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid ${path}:\n${problems}`);
}

function loadBusiness(root: string, id: BusinessId): Business {
  const dir = join(root, id);
  const cfg = readYaml(join(dir, 'rules.yaml'), businessRulesSchema);
  const ads = readYaml(join(dir, 'ads.yaml'), adsSchema);
  const unlisted = Object.keys(ads.ad_details).filter((ad) => !ads.ad_ids.includes(ad));
  if (unlisted.length > 0) throw new Error(`Invalid ${join(dir, 'ads.yaml')}: add ${unlisted.join(', ')} to ad_ids too`);
  const promptPath = join(dir, 'prompt.md');
  const knowledgePath = join(dir, 'knowledge.md');
  readText(promptPath);
  readText(knowledgePath);
  return {
    id,
    brandName: cfg.brand_name ?? env.BRAND_NAME,
    aiEnabled: cfg.ai_enabled,
    routing: {
      usesProductCodes: cfg.routing.uses_product_codes,
      strongKeywords: cfg.routing.strong_keywords,
      weakKeywords: cfg.routing.weak_keywords,
    },
    requiredFields: cfg.order.required_fields,
    handoff: cfg.handoff ? { bulkMinQty: cfg.handoff.bulk_min_qty, media: cfg.handoff.media, rules: cfg.handoff.rules } : null,
    highValuePkr: cfg.order.high_value_pkr ?? null,
    deliveryCities: cfg.order.delivery_cities ?? null,
    adIds: new Set(ads.ad_ids),
    adDetails: ads.ad_details,
    promptPath,
    knowledgePath,
  };
}

/** A keyword or ad that belongs to two businesses could route a chat either way: refuse to start. */
function assertNoOverlap(list: readonly Business[]): void {
  const owner = new Map<string, BusinessId>();
  for (const b of list) {
    const words = [...b.routing.strongKeywords, ...b.routing.weakKeywords].map((k) => `keyword "${k.toLowerCase()}"`);
    for (const key of new Set([...words, ...[...b.adIds].map((a) => `ad "${a}"`)])) {
      const other = owner.get(key);
      if (other) throw new Error(`${key} is used by both ${other} and ${b.id}: keep it in one business only`);
      owner.set(key, b.id);
    }
  }
}

export function loadBusinesses(root = resolve(process.cwd(), 'businesses')): Readonly<Record<BusinessId, Business>> {
  const list = BUSINESS_IDS.map((id) => loadBusiness(root, id));
  assertNoOverlap(list);
  return Object.fromEntries(list.map((b) => [b.id, b])) as Record<BusinessId, Business>;
}

export const businesses = loadBusinesses();

/** Fields an order of this business needs. A chat without a business has no order yet. */
export const requiredFields = (id: BusinessId | null): Business['requiredFields'] => (id ? businesses[id].requiredFields : []);

export const allBusinesses: readonly Business[] = BUSINESS_IDS.map((id) => businesses[id]);
