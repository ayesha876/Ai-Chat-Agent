/** WhatsApp Business Accounts connected through Embedded Signup (whatsapp_accounts). */
import { type Db, pool } from '../pool.js';

export interface WhatsappAccount {
  wabaId: string;
  phoneNumberId: string | null;
  accessTokenEnc: string;
  featureType: string;
  subscribed: boolean;
}

export interface WhatsappAccountsRepo {
  save(account: WhatsappAccount): Promise<void>;
  latest(): Promise<WhatsappAccount | null>;
}

/** A WABA connected again replaces its saved token and phone number. */
export async function save(account: WhatsappAccount, db: Db = pool): Promise<void> {
  await db.query(
    `INSERT INTO whatsapp_accounts (waba_id, phone_number_id, access_token_enc, feature_type, subscribed)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (waba_id) DO UPDATE
       SET phone_number_id = EXCLUDED.phone_number_id,
           access_token_enc = EXCLUDED.access_token_enc,
           feature_type = EXCLUDED.feature_type,
           subscribed = EXCLUDED.subscribed,
           connected_at = now(),
           updated_at = now()`,
    [account.wabaId, account.phoneNumberId, account.accessTokenEnc, account.featureType, account.subscribed],
  );
}

/** The most recently connected account, or null when none was connected yet. */
export async function latest(db: Db = pool): Promise<WhatsappAccount | null> {
  const { rows } = await db.query<{
    waba_id: string;
    phone_number_id: string | null;
    access_token_enc: string;
    feature_type: string;
    subscribed: boolean;
  }>(
    `SELECT waba_id, phone_number_id, access_token_enc, feature_type, subscribed
       FROM whatsapp_accounts ORDER BY connected_at DESC, id DESC LIMIT 1`,
  );
  const row = rows[0];
  if (!row) return null;
  return {
    wabaId: row.waba_id,
    phoneNumberId: row.phone_number_id,
    accessTokenEnc: row.access_token_enc,
    featureType: row.feature_type,
    subscribed: row.subscribed,
  };
}

export const whatsappAccountsRepo: WhatsappAccountsRepo = { save: (a) => save(a), latest: () => latest() };
