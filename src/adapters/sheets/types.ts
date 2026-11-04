/** Order sink. CSV during build (implemented in Phase 6); Google Sheets in Phase 9. */
export interface OrderRow {
  date: string;
  name: string;
  phone: string;
  city: string;
  address: string;
  product: string;
  quantity: number;
  source: string;
  adId: string;
  handledBy: 'ai' | 'owner';
}

export interface SheetsProvider {
  appendOrder(order: OrderRow): Promise<void>;
}
