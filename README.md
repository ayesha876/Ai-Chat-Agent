# WhatsApp Sales Agent

WhatsApp sales assistant on the Meta Cloud API (coexistence mode) with invisible owner takeover.
Built in phases; each phase ends with a test gate. **Current: Phase 6** (orders to the sheet).
Phase 1: webhooks, storage, takeover (approved). Phase 2: Gemini replies (provisionally approved). Phase 3: debounce, no-reply, orders. Phase 4: rule engine, mode switching, echo takeover, race guards (awaiting test gate). Phase 5: owner admin commands. Live-test status: `PENDING_TESTS.md`.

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
| `SHEETS_PROVIDER` | `csv` \| `google_sheets` | `csv` (Phase 6); `google_sheets` in Phase 9 |
| `ALERT_PROVIDER` | `console` \| `telegram` \| `whatsapp` | `console` |

## AI agent (Phase 2)

- **Prompt:** `prompts/sales_agent.md` is used exactly as written. At load time only, `[BRAND]` becomes `BRAND_NAME` (.env, default "Test Store") and the `[loaded from knowledge/products.md]` line becomes the contents of `knowledge/products.md` (HTML `<!-- comments -->` are stripped, so notes there never reach the AI).
- **Knowledge:** `knowledge/products.md` currently holds **DUMMY** products. Replace it with real client data.
- Both files are read once at startup: **restart the server after editing them**.
- **Model:** `GEMINI_MODEL` (default `gemini-3.6-flash`). Temporary Gemini errors (429 / 5xx "high demand") are retried 3 times.
- **Output:** JSON `{reply, action, handoff_reason, order}` is validated. Invalid → one retry → still invalid → **silent handoff** (nothing is sent; chat switches to the owner; owner alert).
- `action: handoff` → the holding reply is sent, then the chat switches to the owner. `order_complete` → saved to the `orders` table with the confirmation, then written to the order sheet (Phase 6).
- **History:** last `agent.history_messages` (20) messages: customer, AI and owner.
- **Typing:** read receipt + typing indicator first, then a human-like pause (`agent.reply_delay` in `rules.yaml`; 0 when `NODE_ENV=test`).

## Conversation flow (Phase 3)

- **Debounce:** each customer message schedules (or pushes back) one reply job in the `reply_jobs` table, in the same transaction that stores the message. The reply waits until the customer is quiet for `debounce.quiet_seconds` (4s), but never longer than `debounce.max_wait_seconds` (15s) after the first message. A worker in the server polls every second. Jobs survive restarts.
- **One reply per turn:** a burst gets one reply that sees every message. If the customer writes again while a reply is being generated, that reply is dropped (`reply_superseded`) and one new reply covers everything. A claim token stops a slow worker from sending after its lease expired.
- **No reply needed:** a turn made only of closers from `no_reply.phrases` ("ok", "thanks", "شکریہ"…), friendly emoji or a sticker gets a read receipt only, with no LLM call. Always replied to: when our last message contained a question, when an order is being collected, when the text has "?", or for unfriendly emoji.
- **Orders:** fields are collected across turns into `conversations.order_draft`. The AI's `order` fields win. Phone, city and quantity typed by the customer fill gaps. The phone is normalized to `92XXXXXXXXXX`, falling back to the WhatsApp number. On `order_complete` the required fields (`order.required_fields`) are checked: complete → `order_complete` event, draft cleared; missing → `order_incomplete` + owner alert. Drafts expire after `order.draft_expiry_hours` (72h).
- After pulling Phase 3, run `npm run migrate` once (adds migration 002).

## Rules, modes and owner takeover (Phase 4)

- **Handoff rules** (`handoff_rules` in `rules.yaml`): checked on every customer turn *before* the AI, with no LLM call. Rules cover asking for a person, refund, complaint/fraud and wholesale. A whole-word phrase match sends the short holding reply in the customer's script (English / Roman Urdu / Urdu), hands the chat to the owner (`mode_reason = rule:<name>`) and alerts them. An empty holding reply means a silent handoff. "Are you a human?" is deliberately not a rule: the AI answers it honestly.
- **Modes** (`core/mode.ts`): `ai` or `human`. Every switch is one conditional UPDATE, so concurrent events can't flip a chat the wrong way.
  - **To owner:** owner echo, a rule, the AI's `handoff`, or an AI failure.
  - **Back to AI:** auto-return once the owner has been quiet for `mode.auto_return_minutes` (60, 0 = off). The AI then answers anything the owner left unanswered. Rule/AI handoffs the owner never replied to stay with the owner unless `auto_return_unanswered_handoffs: true`. Owner commands (`ai` / `take`, Phase 5) switch modes by hand. Default 60 minutes approved by the owner (2026-11-06; the original plan had auto-return off).
- **Echo takeover:** when the owner types in the WhatsApp Business app, the chat switches to `human` **and** the AI reply waiting in the debounce window is cancelled, in the same transaction.
- **Race guards:**
  - **Before sending:** mode and "still the newest turn" are re-checked right before every send.
  - **Own-message echo:** an echo of an AI message still being sent (wamid not stored yet) is recognised as ours, not as a takeover.
  - **Overlap:** if the owner types during the send itself, both messages go out, the owner keeps the chat, and `reply_overlapped_owner` is logged.

## Owner admin commands (Phase 5)

**Plan (approved command list; no other commands without the owner's OK).** Commands are sent from
`OWNER_ADMIN_NUMBER` to the business number. Case insensitive; phone numbers in any format
(`0300...`, `92300...`, `+92 300-...`).

| Command | What it does |
|---|---|
| `ai <number>` | return that chat to AI mode |
| `take <number>` | force that chat to owner mode |
| `status <number>` | mode, order status, last 3 messages |
| `waiting` | list chats currently in owner mode, oldest first, with handoff reason |
| `orders today` | today's order count and total |
| `pause` | stop AI replies for ALL chats (owner handles everything) |
| `resume` | turn AI back on for all chats |
| `help` | show this command list |

Rules:
- Admin messages never go to the AI and never reach any customer.
- Each command gets one short reply (one confirmation line; `status`, `waiting` and `help` are one short message).
- Unknown command → `Command samajh nahi aayi. help likhein.`

How it works (`core/admin.ts`, `core/adminCommands.ts`):
- Every command is recorded by wamid in `admin_commands` in the same transaction as its effect, so a Meta retry never runs it twice. The confirmation is sent after commit; a failed send is logged (`admin_reply_failed`), the command still stands.
- `ai <number>`: chat → AI (`mode_reason = owner_command`); a customer message nobody answered gets an AI reply (normal debounce), like auto-return.
- `take <number>`: chat → owner (`mode_reason = owner_command`) and any pending AI reply is cancelled. These chats are **never** auto-returned; only `ai <number>` gives them back.
- `pause` / `resume`: one flag in `bot_settings` (survives restarts). While paused, customer messages are stored and queued but no reply job runs; a reply already being generated is held, not sent. On `resume` the held replies go out (each chat still re-checks its mode, so chats the owner answered meanwhile stay silent). Owner echo takeover still works while paused.
- Known window (same as the owner typing mid-send, Phase 4): pause and take are checked right before each send. A reply whose send call has already started (well under a second) still goes out.
- `orders today`: completed orders (`orders` table) since midnight in `admin.timezone` (rules.yaml). "Total" is the number of pieces: orders do not carry a price yet.
- Non-text messages from the admin number (photo, reaction, ...) are logged and ignored.
- After pulling Phase 5, run `npm run migrate` once (adds migration 003).

## Real round trip on the Meta test number (meta_test)

1. developers.facebook.com → your app → WhatsApp → **API Setup**: note the test number's *Phone number ID*, *WABA ID*, a temporary *access token*, and add your own phone as a recipient.
2. App settings → Basic → copy **App secret**.
3. In `.env`: `MESSAGING_PROVIDER=meta_test`, and set `META_ACCESS_TOKEN`, `META_APP_SECRET`, `META_PHONE_NUMBER_ID`, `META_WABA_ID`, `META_BUSINESS_NUMBER` (test number digits), and choose a `META_VERIFY_TOKEN`.
4. `npm run dev`, then in another terminal: `ngrok http --url=<your-free-static-domain>.ngrok-free.app 3000`
5. WhatsApp → Configuration → Webhook: callback `https://<domain>.ngrok-free.app/webhook`, verify token = `META_VERIFY_TOKEN` → **Verify and save** → subscribe to the `messages` field.
6. From your phone, send any message to the test number → you receive the AI reply (or the fixed test reply with `LLM_PROVIDER=mock`).

## Orders to the sheet (Phase 6)

**Plan (proposed by Claude from the existing `OrderRow` interface and the Phase 3 gap note; the owner can correct it).**

- [x] **`orders` table (outbox).** Every completed order becomes one `orders` row (status `pending`), written in the **same transaction** that stores the AI's sent confirmation. Either both are saved or neither, so the "order lost between reply and save" gap is closed: a replayed job can no longer see the turn as answered while the order is missing.
- [x] **Sheet writer.** A background loop (same process as the reply worker) appends `pending` rows to the sheet, oldest first, and marks them `written`. A failure is retried with a growing delay; after 5 failures the row becomes `failed` and the owner is alerted with the order details (never lost silently).
- [x] **No duplicate sheet rows.** Each row carries the order id; the writer skips an id that is already in the sheet (covers a crash between "appended" and "marked written").
- [x] **CSV provider** (`SHEETS_PROVIDER=csv`, file `ORDERS_CSV_PATH`, default `data/orders.csv`, git-ignored). Columns: `order_id, date, name, phone, city, address, product, quantity, source, ad_id, handled_by`. Date/time in `admin.timezone`. Opens in Excel / Google Sheets. Cells starting with `= + - @` are prefixed with `'` so customer text can never run as a spreadsheet formula. `google_sheets` comes in Phase 9 (fails at startup with a clear message until then).
- [x] **`orders today`** reads from the `orders` table (count + total pieces; same reply text as Phase 5).
- [x] **Incomplete orders** (`order_incomplete`) stay as they are: not written to the sheet, owner alerted.
- Code: `core/orders.ts` (plan → save in the reply's transaction → notify), `core/sheetWriter.ts`, `adapters/sheets/csv.ts`, migration 004 (run `npm run migrate` once after pulling).
- Not in Phase 6: prices / rupee totals (orders do not carry a price), orders the owner takes by hand (`handled_by` is `ai` for now), Google Sheets API.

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
