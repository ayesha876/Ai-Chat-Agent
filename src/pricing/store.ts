/** The price list of each business that has a calculator. Loaded at startup: a broken file stops the app. */
import { resolve } from 'node:path';
import type { BusinessId } from '../business/ids.js';
import { type Pricing, loadPricing } from './config.js';

export const pricingOf: Readonly<Record<BusinessId, Pricing | null>> = {
  wood: null, // its prices are in knowledge.md
  printing: loadPricing(resolve(process.cwd(), 'businesses/printing/pricing.yaml')),
};
