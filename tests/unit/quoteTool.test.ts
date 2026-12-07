import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPricing } from '../../src/pricing/config.js';
import { quotePrice } from '../../src/pricing/engine.js';
import { createQuoteTool } from '../../src/pricing/tool.js';

const pricing = loadPricing(resolve('businesses/printing/pricing.yaml'));
const tool = () => createQuoteTool(pricing);
const SHIRT = { product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in', qty: 12 };

describe('quote_price tool', () => {
  it('offers exactly the products of pricing.yaml, and no price', () => {
    const { definition } = tool();
    expect(definition.name).toBe('quote_price');
    expect(definition.input_schema.properties.product.enum).toEqual(Object.keys(pricing.products));
    expect(definition.input_schema.additionalProperties).toBe(false);
    expect(JSON.stringify(definition)).not.toMatch(/\bRs\b|\b(750|850|1000|500)\b/);
  });

  it('only offers printing types that some product accepts', () => {
    const { definition } = tool();
    for (const print_type of definition.input_schema.properties.print_type.enum) {
      const accepted = Object.keys(pricing.products).some((product) => {
        const q = quotePrice({ product, print_type, width: 2, height: 2, unit: 'in', qty: 1 }, pricing);
        return q.status !== 'rejected';
      });
      expect([print_type, accepted]).toEqual([print_type, true]);
    }
  });

  it('is identical every time, so the prompt cache keeps working', () => {
    expect(JSON.stringify(tool().definition)).toBe(JSON.stringify(tool().definition));
  });

  it("returns the engine's answer and remembers it for the reply guard", () => {
    const t = tool();
    expect(JSON.parse(t.run(SHIRT))).toEqual(quotePrice(SHIRT, pricing));
    t.run({ product: 'bottle', print_type: 'uv', qty: 10 });
    expect(t.calls().map((c) => c.quote.status)).toEqual(['ok', 'needs_owner']);
    expect(t.calls()[0]?.input).toEqual(SHIRT);
  });

  it('treats null as "not given"', () => {
    expect(JSON.parse(tool().run({ product: 'mug_inner', print_type: 'sublimation', width: null, height: null, unit: null, qty: 2 }))).toMatchObject({
      status: 'ok',
      order_total: 1200,
    });
  });

  it('never throws on nonsense from the model', () => {
    for (const input of [null, 'x', [], { product: 5 }]) {
      expect(JSON.parse(tool().run(input))).toMatchObject({ status: 'rejected' });
    }
  });

  it('each turn starts without old answers', () => {
    tool().run(SHIRT);
    expect(tool().calls()).toEqual([]);
  });
});
