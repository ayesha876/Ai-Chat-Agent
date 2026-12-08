/** Owner alert channel. Console during build; production channel chosen in Phase 9. */
export interface HandoffAlert {
  customerName?: string;
  phone: string;
  source: string;
  reason: string;
  /** What the customer wants to order, as far as it is known. */
  details?: string;
  summary: string;
}

export interface AlertProvider {
  sendHandoffAlert(alert: HandoffAlert): Promise<void>;
  sendText(text: string): Promise<void>;
}
