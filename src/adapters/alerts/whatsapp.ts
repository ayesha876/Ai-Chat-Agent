/**
 * WhatsApp owner alerts (ALERT_PROVIDER=whatsapp): alerts go from the business number to the
 * owner's personal number (OWNER_ADMIN_NUMBER).
 *
 * Meta's 24h rule applies to the owner too:
 *  - The owner wrote to the business number in the last 24h (any admin command) -> plain text, free.
 *  - Otherwise -> the approved template (e.g. owner_alert, body "Store alert: {{1}}"), a paid utility message.
 *  - Meta answers 131047 on a plain text (our clock was a bit off) -> the template.
 * Any other failure is thrown, so the caller's retry / failure log keeps working.
 */
import { WINDOW_CLOSED_CODE, isServiceWindowOpen } from '../../core/windows.js';
import { logger } from '../../logger.js';
import { GraphApiError } from '../messaging/graphClient.js';
import type { MessagingProvider } from '../messaging/types.js';
import type { AlertProvider, HandoffAlert } from './types.js';

const WINDOW_HOURS = 24;
const HOUR_MS = 3_600_000;
/** Meta's limit for one template body parameter is about 1024 characters; keep a margin. */
export const TEMPLATE_PARAM_MAX_CHARS = 900;

export interface WhatsAppAlertOptions {
  messaging: MessagingProvider;
  ownerNumber: string;
  templateName: string;
  templateLanguage: string;
  safetyMinutes: number;
  /** When the owner last wrote to the business number (null = never / unknown). */
  lastOwnerMessageAt: () => Promise<Date | null>;
  now?: () => Date;
}

export function formatHandoffAlert(alert: HandoffAlert): string {
  const who = alert.customerName ? `${alert.customerName} (${alert.phone})` : alert.phone;
  return [
    `Chat aap ke paas: ${who}`,
    `Wajah: ${alert.reason}`,
    ...(alert.details ? [alert.details] : []),
    `Source: ${alert.source}`,
    `Summary: ${alert.summary}`,
  ].join('\n');
}

/** Meta rejects template parameters with newlines, tabs or more than 4 spaces in a row. */
export function toTemplateParam(text: string): string {
  const flat = text
    .replace(/\s*\n\s*/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '-';
  return flat.length > TEMPLATE_PARAM_MAX_CHARS ? `${flat.slice(0, TEMPLATE_PARAM_MAX_CHARS - 3)}...` : flat;
}

const isWindowClosedError = (err: unknown) => err instanceof GraphApiError && err.metaCode === WINDOW_CLOSED_CODE;

export class WhatsAppAlertProvider implements AlertProvider {
  constructor(private readonly opts: WhatsAppAlertOptions) {}

  async sendHandoffAlert(alert: HandoffAlert): Promise<void> {
    await this.sendText(formatHandoffAlert(alert));
  }

  async sendText(text: string): Promise<void> {
    if (await this.ownerWindowOpen()) {
      try {
        await this.opts.messaging.sendText(this.opts.ownerNumber, text);
        return;
      } catch (err) {
        if (!isWindowClosedError(err)) throw err;
        logger.info('owner 24h window closed on Meta side: sending the alert as a template');
      }
    }
    await this.sendTemplate(text);
  }

  private async sendTemplate(text: string): Promise<void> {
    const { messaging, ownerNumber, templateName, templateLanguage } = this.opts;
    await messaging.sendTemplate(ownerNumber, templateName, templateLanguage, [toTemplateParam(text)]);
  }

  private async ownerWindowOpen(): Promise<boolean> {
    const last = await this.opts.lastOwnerMessageAt();
    if (!last) return false;
    const now = this.opts.now?.() ?? new Date();
    const expiresAt = new Date(last.getTime() + WINDOW_HOURS * HOUR_MS);
    return isServiceWindowOpen(expiresAt, now, this.opts.safetyMinutes);
  }
}
