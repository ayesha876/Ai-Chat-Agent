/** Order sink. CSV during build (Phase 6); Google Sheets in Phase 9. */
export interface OrderRow {
  /** orders.id: lets the writer skip an order that is already in the sheet. */
  orderId: number;
  /** Local date and time (rules.yaml admin.timezone), e.g. "2026-11-07 14:05". */
  date: string;
  name: string;
  phone: string;
  city: string;
  address: string;
  product: string;
  quantity: number | null;
  source: string;
  adId: string;
  handledBy: 'ai' | 'owner';
}

export interface SheetsProvider {
  /** True if a row with this order id is already in the sheet. */
  hasOrder(orderId: number): Promise<boolean>;
  appendOrder(order: OrderRow): Promise<void>;
}
