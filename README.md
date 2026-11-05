# WhatsApp Sales Agent

WhatsApp sales assistant on the Meta Cloud API (coexistence mode) with invisible owner takeover.
Built in phases; each phase ends with a test gate. **Current: Phase 3** (debounce, one reply per turn, no-reply detection, order extraction).
Phase 1: webhooks, storage, takeover (approved). Phase 2: Gemini replies (provisionally approved; live tests pending — see `PENDING_TESTS.md`).

## Setup (Windows, Node 22+)

1. `npm install`
2. Create a free Supabase project → **Connect** → copy the **Session pooler** URI.
3. `copy .env.example .env` and set `DATABASE_URL` (other values can stay as-is for the simulator).
4. `npm run migrate` — creates tables in the `public` schema.

## Run

| What | Command |
|---|---|
| Server (auto-reload) | `npm run dev` |
| Simulator (2nd terminal) | `npm run sim` → type `help` |
| All tests | `npm test` (integration tests use an isolated `test` schema) |
| Unit tests only (no DB) | `npm run test:unit` |
| Coverage | `npm run test:coverage` |
| Type check | `npm run typecheck` |
| DB connection check | `npx tsx scripts/db-check.ts` |
| Live sample chats (real Gemini, `test` schema) | `npx tsx scripts/sample-chats.ts [IDs]` — see `PENDING_TESTS.md` |

## Adapter switches (`.env`)

| Variable | Values | Status |
|---|---|---|
| `MESSAGING_PROVIDER` | `simulator` \| `meta_test` \| `meta_live` | all three (same Graph client, different URL) |
| `LLM_PROVIDER` | `mock` \| `free` \| `claude` | `mock` (fixed reply, tests) and `free` (Gemini, needs `GEMINI_API_KEY`) |
| `SHEETS_PROVIDER` | `csv` \| `google_sheets` | Phase 6 |
| `ALERT_PROVIDER` | `console` \| `telegram` \| `whatsapp` | `console` |

## AI agent (Phase 2)

- **Prompt:** `prompts/sales_agent.md` is used exactly as written. At load time only, `[BRAND]` becomes `BRAND_NAME` (.env, default "Test Store") and the `[loaded from knowledge/products.md]` line becomes the contents of `knowledge/products.md` (HTML `<!-- comments -->` are stripped, so notes there never reach the AI).
- **Knowledge:** `knowledge/products.md` currently holds **DUMMY** products. Replace it with real client data.
- Both files are read once at startup: **restart the server after editing them**.
- **Model:** `GEMINI_MODEL` (default `gemini-3.6-flash`). Temporary Gemini errors (429 / 5xx "high demand") are retried 3 times.
- **Output:** JSON `{reply, action, handoff_reason, order}` is validated. Invalid → one retry → still invalid → **silent handoff** (nothing is sent; chat switches to the owner; owner alert).
- `action: handoff` → the holding reply is sent, then the chat switches to the owner. `order_complete` → logged (Phase 6 writes it to the sheet).
- **History:** last `agent.history_messages` (20) messages: customer, AI and owner.
- **Typing:** read receipt + typing indicator first, then a human-like pause (`agent.reply_delay` in `rules.yaml`; 0 when `NODE_ENV=test`).

## Conversation flow (Phase 3)

- **Debounce:** each customer message schedules (or pushes back) one reply job in the `reply_jobs` table, in the same transaction that stores the message. The reply waits until the customer is quiet for `debounce.quiet_seconds` (4s), but never longer than `debounce.max_wait_seconds` (15s) after the first message. A worker in the server polls every second. Jobs survive restarts.
- **One reply per turn:** a burst gets one reply that sees every message. If the customer writes again while a reply is being generated, that reply is dropped (`reply_superseded`) and one new reply covers everything. A claim token stops a slow worker from sending after its lease expired.
- **No reply needed:** a turn made only of closers from `no_reply.phrases` ("ok", "thanks", "شکریہ"…), friendly emoji or a sticker gets a read receipt only, with no LLM call. Always replied to: when our last message contained a question, when an order is being collected, when the text has "?", or for unfriendly emoji.
- **Orders:** fields are collected across turns into `conversations.order_draft`. The AI's `order` fields win. Phone, city and quantity typed by the customer fill gaps. The phone is normalized to `92XXXXXXXXXX`, falling back to the WhatsApp number. On `order_complete` the required fields (`order.required_fields`) are checked: complete → `order_complete` event, draft cleared; missing → `order_incomplete` + owner alert. Drafts expire after `order.draft_expiry_hours` (72h).
- After pulling Phase 3, run `npm run migrate` once (adds migration 002).

## Real round trip on the Meta test number (meta_test)

1. developers.facebook.com → your app → WhatsApp → **API Setup**: note the test number's *Phone number ID*, *WABA ID*, a temporary *access token*, and add your own phone as a recipient.
2. App settings → Basic → copy **App secret**.
3. In `.env`: `MESSAGING_PROVIDER=meta_test`, and set `META_ACCESS_TOKEN`, `META_APP_SECRET`, `META_PHONE_NUMBER_ID`, `META_WABA_ID`, `META_BUSINESS_NUMBER` (test number digits), and choose a `META_VERIFY_TOKEN`.
4. `npm run dev`, then in another terminal: `ngrok http --url=<your-free-static-domain>.ngrok-free.app 3000`
5. WhatsApp → Configuration → Webhook: callback `https://<domain>.ngrok-free.app/webhook`, verify token = `META_VERIFY_TOKEN` → **Verify and save** → subscribe to the `messages` field.
6. From your phone, send any message to the test number → you receive the AI reply (or the fixed test reply with `LLM_PROVIDER=mock`).

## Planned for later phases

**Phase 6 (orders to the sheet):**
- [ ] **Close the "order lost between reply and save" gap.** Today the confirmation is sent first and the order is saved after (`core/reply.ts` → `trackOrder`). If the server dies in between, the replayed job sees the turn as answered and the order is never saved. Fix in Phase 6: write the order to an outbox/`orders` row (status `pending`) in the same step that records the sent reply, and let the sheet writer retry pending rows until they are written.

## Phase 9 go-live checklist

Items deferred until go-live. Do not skip any before switching to `meta_live`.

- [ ] **`DATABASE_CA_CERT`**: download Supabase's CA certificate (Database settings → SSL), save it outside the repo, and set its path in `.env`. Without it the DB connection is encrypted but the server certificate is not verified; the app refuses to start with `NODE_ENV=production` until it is set.
- [ ] **`knowledge/products.md`**: replace the DUMMY products with the real client catalogue, prices, delivery, COD and return policy.
- [ ] **`BRAND_NAME`**: set the real brand name in `.env`.

## Layout

```
src/        server, webhook (signature, parse), adapters, core logic, db (pool, migrations, repos)
simulator/  CLI + fake Graph API + Meta-format payload builders
prompts/    system prompt (sales_agent.md, used word for word)
knowledge/  products.md (inserted into the prompt)
scripts/    db-check, sample-chats
tests/      unit/ (no DB) and integration/ (Supabase "test" schema)
rules.yaml  editable business rules
```
