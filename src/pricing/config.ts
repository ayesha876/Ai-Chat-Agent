/**
 * Loads and validates a pricing.yaml. A typo, a negative price or an unknown printing type stops
 * the app with a clear error instead of producing a wrong quote.
 * `to_confirm` = the owner has not given this value yet; the engine never guesses it.
 */
import { z } from 'zod';
import { readYaml } from '../business/registry.js';

const toConfirm = z.literal('to_confirm');
const needsOwner = z.literal('needs_owner');
const rupees = z.number().nonnegative();
const rate = z.number().positive();
const maxQty = z.number().int().positive();
/** Facts about a product that do not change its price. */
const info = z.string().min(1).optional();

const printRateSchema = z.strictObject({
  per: z.enum(['sq_in', 'piece']),
  rate,
  methods: z.array(z.string()).optional(),
  applies_to: z.array(z.string()).optional(),
  not_for: z.array(z.string()).optional(),
  sides: z.literal(1).optional(),
  double_side: needsOwner.optional(),
  same_rate_both_methods: z.union([toConfirm, z.literal(true)]).optional(),
  slab: toConfirm.optional(),
  note: info,
});

const common = { name: z.string().min(1), desc: info, note: info, slab: toConfirm.optional(), slab_max: maxQty.optional() };

/** Plain product plus optional printing (shirts, mugs, stickers...). */
const printedSchema = z.strictObject({
  ...common,
  plain: z.union([rupees, toConfirm]),
  print: z.array(z.string()).min(1),
  /** A printing service: its price never includes a product. */
  printing_only: z.literal(true).optional(),
  moq_meaning: info,
  sizes: info,
  size: info,
  other_sizes: info,
  colours: info,
  fabric_gsm: info,
  sleeve_price_difference: info,
});
/** Priced by area, printing included (flex). */
const areaSchema = z.strictObject({ ...common, per: z.literal('sq_ft'), rate, includes_printing: z.literal(true) });
/** One fixed size at one price, UV printing included (acrylic shield). */
const fixedSchema = z.strictObject({
  ...common,
  price_with_uv_print: rate,
  size_unit: z.union([toConfirm, z.enum(['in', 'ft'])]),
  other_sizes: needsOwner,
  custom: needsOwner,
});

const goldenSchema = z.strictObject({
  product: z.string(),
  print: z.string().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  unit: z.enum(['in', 'ft']).optional(),
  sides: z.number().optional(),
  qty: z.number().optional(),
  total: z.number().optional(),
  order_total: z.number().optional(),
  printing_only: z.number().optional(),
  expect: z.enum(['needs_owner', 'rejected']).optional(),
});

const pricingSchema = z
  .strictObject({
    currency: z.literal('PKR'),
    unknown_slab_max_qty: maxQty,
    print_rates: z.record(z.string(), printRateSchema),
    products: z.record(z.string(), z.union([printedSchema, areaSchema, fixedSchema])),
    business_info_to_confirm: z.array(z.string()),
    golden_tests: z.array(goldenSchema),
  })
  .superRefine((p, ctx) => {
    for (const [id, product] of Object.entries(p.products)) {
      if (!('print' in product)) continue;
      for (const key of product.print) {
        const r = Object.hasOwn(p.print_rates, key) ? p.print_rates[key] : undefined;
        const allowed = r && (r.applies_to?.includes(id) ?? true) && !r.not_for?.includes(id);
        if (!allowed) {
          const message = r ? `printing type "${key}" is not for this product` : `unknown printing type "${key}"`;
          ctx.addIssue({ code: 'custom', path: ['products', id, 'print'], message });
        }
      }
    }
  });

export type Pricing = z.infer<typeof pricingSchema>;
export type PrintRate = z.infer<typeof printRateSchema>;
export type PrintedProduct = z.infer<typeof printedSchema>;
export type AreaProduct = z.infer<typeof areaSchema>;
export type FixedProduct = z.infer<typeof fixedSchema>;
export type Product = PrintedProduct | AreaProduct | FixedProduct;

export const loadPricing = (path: string): Pricing => readYaml(path, pricingSchema);
