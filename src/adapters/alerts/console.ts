/**
 * Console alerts: writes owner alerts to the server log (build phase). In production the log must not
 * hold customer data, so only the fact that there was an alert is written.
 */
import { logger, maskPhone } from '../../logger.js';
import type { AlertProvider, HandoffAlert } from './types.js';

export class ConsoleAlertProvider implements AlertProvider {
  constructor(private readonly showText: boolean) {}

  async sendHandoffAlert(alert: HandoffAlert): Promise<void> {
    logger.info(this.showText ? { alert } : { phone: maskPhone(alert.phone) }, 'OWNER ALERT: handoff');
  }

  async sendText(text: string): Promise<void> {
    logger.info(this.showText ? { text } : { characters: text.length }, 'OWNER ALERT');
  }
}
