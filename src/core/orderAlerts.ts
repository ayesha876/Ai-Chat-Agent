/**
 * Owner alert for every completed order. The order is already in the database; an alert that
 * fails is sent again with a growing delay until it goes out, also after a restart.
 */
import type { Adapters } from '../adapters/index.js';
import { businesses } from '../business/registry.js';
import * as ordersRepo from '../db/repos/orders.js';
import type { OrderToAlert } from '../db/repos/orders.js';
import { logger } from '../logger.js';
import { pricingOf } from '../pricing/store.js';
import { oneLine } from './alertText.js';

const ALERT_POLL_MS = 5000;
const MAX_ADDRESS_CHARS = 500;

/** A city without a delivery time in the knowledge: the customer still has to hear it from the owner. */
function cityNote(o: OrderToAlert): string {
  const cities = o.businessId && businesses[o.businessId].deliveryCities;
  if (!cities || !o.city) return '';
  const city = o.city.toLowerCase();
  return cities.some((c) => city.includes(c.toLowerCase())) ? '' : 'is city ka delivery time customer ko batayein';
}

export function formatOrderAlert(o: OrderToAlert): string {
  const brand = o.businessId ? ` (${businesses[o.businessId].brandName})` : '';
  const lines: [string, string][] = [
    // The name alone is shortened, so the phone number always shows.
    ['Customer', oneLine([oneLine([o.name]), o.phone], MAX_ADDRESS_CHARS)],
    ['WhatsApp chat', o.phone === o.chatNumber ? '' : o.chatNumber],
    ['Product', oneLine([o.product])],
    ['Quantity', o.quantity === null ? '' : String(o.quantity)],
    ['Print', oneLine([o.printType, o.printSize])],
    // Without a calculator this is only the catalogue price of the products.
    [o.businessId && pricingOf[o.businessId] ? 'Total' : 'Value (delivery ke baghair)', o.quotedTotal === null ? '' : `Rs ${o.quotedTotal}`],
    ['Source', o.source],
    ['Note', cityNote(o)],
    // Last: a template message cuts off the end of a long alert.
    ['Address', oneLine([o.address, o.city], MAX_ADDRESS_CHARS)],
  ];
  return [`Naya order #${o.id}${brand}`, ...lines.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`)].join('\n');
}

/** Sends every alert that is due. Returns how many went out. Tests pass `now`. */
export async function alertNewOrders(adapters: Adapters, now: Date = new Date()): Promise<number> {
  let sent = 0;
  for (let o = await ordersRepo.claimDueAlert(now); o; o = await ordersRepo.claimDueAlert(now)) {
    try {
      await adapters.alerts.sendText(formatOrderAlert(o));
    } catch (err) {
      logger.error({ err, orderId: o.id }, 'order alert failed, it is tried again later');
      continue;
    }
    await ordersRepo.markAlerted(o.id);
    sent++;
  }
  return sent;
}

/** Starts polling. Returns a stop function (used on shutdown). */
export function startOrderAlerts(adapters: Adapters, intervalMs = ALERT_POLL_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    alertNewOrders(adapters)
      .catch((err: unknown) => logger.error({ err }, 'order alert poll failed'))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
