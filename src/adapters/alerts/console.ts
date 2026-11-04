/** Console alerts: writes owner alerts to the server log (build phase). */
import { logger } from '../../logger.js';
import type { AlertProvider, HandoffAlert } from './types.js';

export class ConsoleAlertProvider implements AlertProvider {
  async sendHandoffAlert(alert: HandoffAlert): Promise<void> {
    logger.info({ alert }, 'OWNER ALERT: handoff');
  }

  async sendText(text: string): Promise<void> {
    logger.info({ text }, 'OWNER ALERT');
  }
}
