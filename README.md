# AI Chat Agent (WhatsApp Sales Agent)

AI Chat Agent is a WhatsApp sales assistant for e-commerce stores that get their leads from Facebook,
Instagram and TikTok ads. It answers customers on the store's WhatsApp number in the same language and
script they write in (English, Roman Urdu, Urdu script, or a mix), answers product questions from a
catalogue file, and collects orders (name, phone, city, address, product, quantity) into an order sheet.
The owner can take over any chat at any time just by replying from the WhatsApp Business app: the AI
steps back silently and the customer never sees a switch. It is built to keep Meta and LLM costs low:
it batches bursts of messages into one reply, skips replies that are not needed, and tracks Meta's
free message windows.

## Features

- **Multilingual replies** in English, Roman Urdu, Urdu script and mixed messages, matching the customer's tone and length.
- **Product answers** from `businesses/wood/knowledge.md` (prices, sizes, delivery, COD and return policy).
- **Order capture across turns**: fields are collected over several messages, the phone is normalized, missing fields are flagged to the owner, and completed orders are written to a CSV order sheet.
- **Invisible owner takeover**: when the owner types in the WhatsApp Business app (Meta coexistence mode), the chat switches to the owner and any pending AI reply is cancelled. Chats return to the AI after a quiet period (configurable).
- **Handoff rules** (`rules.yaml`): requests for a person, refunds, complaints and wholesale go straight to the owner with a short holding reply, without an LLM call.
- **Owner admin commands** sent from the owner's own WhatsApp number (see below).
- **Owner alerts** for handoffs, incomplete orders, failed deliveries, closed 24h windows and free tier limits, sent to the owner's personal WhatsApp (`ALERT_PROVIDER=whatsapp`) or to the server log (`console`).
- **Reliable by design**: webhook signature check, duplicate webhook protection, reply jobs that survive restarts, race guards before every send, and an order outbox so no order is lost.
- **Simulator**: a local CLI and fake Meta Graph API to test full conversations with no Meta account.

## Architecture

```
Meta WhatsApp Cloud API
        |  webhook (signed)
        v
  Express server (src/app.ts)
        |-- webhook/   verify signature, parse and sanitize Meta payloads
        |-- core/      inbound handling, rule engine, modes, debounce, reply worker,
        |              AI agent, order extraction, admin commands, windows and costs
        |-- adapters/  messaging (Graph API / simulator), LLM (Gemini / mock),
        |              sheets (CSV), alerts (console)
        |-- db/        PostgreSQL pool, migrations, repositories
        v
  Supabase PostgreSQL           Order sheet (CSV)
```

Flow: a customer message is stored and a reply job is scheduled in the same transaction. The reply worker
waits until the customer is quiet, checks rules, mode and the 24h window, calls the LLM once for the whole
turn, validates its JSON output, sends one reply, and saves any completed order to the outbox. A separate
loop writes outbox orders to the sheet.

### Folder structure

```
src/
  server.ts          entry point (HTTP server, reply worker, sheet writer)
  app.ts             Express app: /health, /webhook, /privacy, /data-deletion and /admin/whatsapp routes
  config/            env validation (env.ts) and rules.yaml loader (rules.ts)
  webhook/           signature check, payload parsing, sanitizing
  core/              business logic (agent, reply, replyWorker, ruleEngine, mode,
                     admin, orders, sheetWriter, windows, costs, ...)
  adapters/          messaging, llm, sheets, alerts
  db/                pool, migrate.ts, migrations/*.sql, repos/
simulator/           CLI, fake Graph API and Meta-format payload builders
businesses/wood/     prompt.md, knowledge.md (catalogue), rules.yaml, ads.yaml
businesses/printing/ the same, plus pricing.yaml
scripts/             db-check, sample-chats, cost-report
tests/               unit/ (no DB) and integration/ (isolated "test" schema)
rules.yaml           editable business rules
```

## Tech stack

- Node.js 22+, TypeScript (run directly with `tsx`)
- Express 5
- PostgreSQL on Supabase (`pg`)
- Meta WhatsApp Cloud API (Graph API)
- Google Gemini as the LLM provider (`LLM_PROVIDER=free`); a mock provider for tests
- Zod (config validation), YAML (rules), Pino (logging)
- Vitest and Supertest (tests)

## Setup

### Requirements

- Node.js 22 or newer
- A free Supabase project (PostgreSQL)
- A Google AI Studio API key (only for real AI replies; the mock provider needs none)
- A Meta developer app with WhatsApp (only for real WhatsApp; the simulator needs none)

### Install

```
npm install
```

### Environment variables

Copy `.env.example` to `.env` and fill in the values. Every variable is listed there with a one-line comment.

```
cp .env.example .env        # Windows: copy .env.example .env
```

Variables: `NODE_ENV`, `PORT`, `LOG_LEVEL`, `MESSAGING_PROVIDER`, `LLM_PROVIDER`, `GEMINI_API_KEY`,
`GEMINI_MODEL`, `GEMINI_THINKING_LEVEL`, `BRAND_NAME`, `PRIVACY_BUSINESS_NAME`, `SHEETS_PROVIDER`, `ORDERS_CSV_PATH`,
`ALERT_PROVIDER`, `ALERT_TEMPLATE_NAME`, `ALERT_TEMPLATE_LANGUAGE`, `DATABASE_URL`, `DATABASE_SSL`, `DATABASE_CA_CERT`, `DB_SCHEMA`, `META_APP_SECRET`,
`META_VERIFY_TOKEN`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_WABA_ID`, `META_BUSINESS_NUMBER`,
`META_GRAPH_VERSION`, `ADMIN_PASSWORD`, `META_APP_ID`, `META_ES_CONFIG_ID`, `META_ES_COEXISTENCE`, `SIMULATOR_GRAPH_PORT`, `SIMULATOR_GRAPH_URL`, `SIMULATOR_WEBHOOK_URL`,
`OWNER_ADMIN_NUMBER`.

For the simulator, the `META_*` values can be any test values (for example digits for the IDs and any
8+ character secret). The config is validated at startup and the server stops with a clear message if
something is missing.

### Database and migrations

1. In Supabase, open **Connect** and copy the **Session pooler** connection string into `DATABASE_URL`.
2. Run the migrations (safe to run again; each migration is applied once):

```
npm run migrate
```

3. Optional connection check: `npx tsx scripts/db-check.ts`

### Run

```
npm run dev      # development, auto reload
npm start        # normal start
```

The server listens on `PORT` (default 3000) and exposes `GET /health`, `GET/POST /webhook`, the public `GET /privacy` and `GET /data-deletion` pages Meta needs for Live mode, and the password-protected `GET /admin/whatsapp` page (Embedded Signup, phone numbers, message templates, send a test text message; off until `ADMIN_PASSWORD` has 12+ characters).

### Simulator

Start the server, then in a second terminal:

```
npm run sim
```

Type `help` to see the simulator commands (send text, switch customer, simulate ad clicks, owner echo,
admin commands, failed deliveries).

### Tests

```
npm test                    # all tests (integration tests use an isolated "test" schema)
npm run test:unit           # unit tests only, no database needed
npm run test:integration    # integration tests (needs DATABASE_URL)
npm run test:coverage       # coverage report
npm run typecheck           # TypeScript check
```

## Configuration files

| File | What it controls |
|---|---|
| `businesses/<name>/prompt.md` | The AI's system prompt for that business: language matching, style, honesty, order collection and the JSON output format. `[BRAND]` is replaced with `brand_name` from its `rules.yaml` (or `BRAND_NAME`) and the `[loaded from ...]` line with its `knowledge.md`. |
| `businesses/<name>/rules.yaml`, `ads.yaml` | Routing keywords, required order fields, AI on/off, and the ad IDs of that business. |
| `businesses/printing/pricing.yaml` | Printing prices, read only by the price engine (`src/pricing/`). `to_confirm` = not known yet, goes to the owner. Run `npm run test:unit` after a change: its `golden_tests` must match. |
| `businesses/<name>/knowledge.md` | The catalogue the AI answers from: products, codes, sizes, prices, delivery, COD and return policy. HTML comments are stripped before it reaches the AI. |
| `rules.yaml` | Business rules: ad entry points, agent history and reply delay, debounce timing, no-reply phrases, required order fields, handoff rules and holding replies, auto-return timing, admin timezone, 24h window safety margin, cost tracking rates and free tier alerts. |

Restart the server after editing any of these files.

## Owner admin commands

Sent from `OWNER_ADMIN_NUMBER` to the business number. Not case sensitive; numbers can be in any format
(`0300...`, `92300...`, `+92 300-...`). Admin messages never reach the AI or any customer.

| Command | What it does |
|---|---|
| `ai <number>` | Return that chat to AI mode |
| `take <number>` | Force that chat to owner mode (never auto-returned) |
| `status <number>` | Mode, order status, last 3 messages, 24h window and free ad window |
| `waiting` | Chats currently with the owner, oldest first, with the handoff reason |
| `orders today` | Today's order count and total pieces |
| `pause` | Stop AI replies for all chats |
| `resume` | Turn AI replies back on for all chats |
| `cost` | Today's and this month's messages: free vs. billable, free tier used, estimated cost |
| `ignore <number>` | The AI never answers this number (stored in the database, kept across restarts) |
| `unignore <number>` | Ends the ignore |
| `switch <number> wood` / `printing` | Moves the chat to the other business. Keywords cannot move it back for 24 hours |
| `help` | Show the command list |

## Two businesses on one number

Each new chat is routed once, first match wins:

1. The Facebook / Instagram ad, if its ID is in a business's `ads.yaml`
2. Free keywords and product codes (`routing` in `businesses/<name>/rules.yaml`)
3. One short AI check (the same call that decides who is writing)
4. One fixed question (`routing.question` in `rules.yaml`); if the answer is still unclear, the owner

A routed chat moves only if the customer clicks the other business's ad, clearly names its products with no order in progress, or the owner sends `switch`. If the customer names the other business in any other case, the owner gets one alert. `ai_enabled: false` in a business's `rules.yaml` sends its chats to the owner after a holding reply (printing, until its agent is built).

Updating a running server to this version: stop the server, run `npm run migrate`, then start the new version.

## Who the bot answers (Phase 5B)

Checked before the AI, in this order (settings in `rules.yaml` under `audience`):

1. **Group messages**: never answered (not even stored).
2. **Ignored numbers** (`ignore` / `unignore` commands): stored, never answered. `audience.ignore_numbers` in `rules.yaml` is only a seed list loaded at startup; the commands win and survive restarts.
3. **Facebook / Instagram ad messages**: always a customer, no check, even for a saved contact.
4. **Saved contacts** on the owner's phone (synced from Meta's contact sync webhook in coexistence): not answered.
5. **New unsaved numbers**: a product code (P-09, K-12, D-15) or a shopping word (`customer_keywords`) means customer, for free. Otherwise ONE cheap AI check (Claude `CLASSIFIER_MODEL`) decides: customer, personal, supplier or courier. Unclear means customer.

The result is stored per number, so the check never runs twice. Personal, supplier and courier chats get no reply and no read receipt. The chat goes to the owner silently (no alert) and is never auto-returned. `ai <number>` makes the number a customer.

Storage: three small tables keyed by phone number (`saved_contacts`, `number_audience`, `ignored_numbers`), about 150 bytes per number including the index. 10,000 numbers take about 1.5 MB, under 1% of Supabase's free 500 MB.

## Owner alerts on WhatsApp

With `ALERT_PROVIDER=whatsapp`, alerts go from the business number to `OWNER_ADMIN_NUMBER` (your
personal number; it must be different from the business number, because WhatsApp cannot message itself).

- If you sent any admin command in the last 24 hours, the alert is a normal text (free).
- Otherwise Meta only allows an approved template, so the alert is sent as the template
  `ALERT_TEMPLATE_NAME` (a paid utility message). Create it once in WhatsApp Manager:
  Category **Utility**, name `owner_alert`, language **English** (`en`), body `Store alert: {{1}}`.
- Tip: send `help` from your personal number once a day to keep alerts free.
- If an alert cannot be sent, the error is logged and the existing retry/failure handling applies.

## Cost saving features

- **Debounce**: a burst of messages waits until the customer is quiet (4s by default, never more than 15s) and gets one reply.
- **One reply per turn**: if the customer writes again while a reply is being generated, that reply is dropped and one new reply covers everything. One LLM call per turn.
- **No-reply detection**: closers like "ok", "thanks", "شکریہ", friendly emoji or stickers get a read receipt only, with no LLM call and no message sent.
- **Rule-based handoffs** are matched without an LLM call.
- **Free entry point tracking**: chats from Click-to-WhatsApp ads open a free window; its real expiry is read from Meta's status webhooks.
- **24h window guard**: nothing is sent outside the customer service window, so no failed or unexpected paid sends.
- **Cost records and alerts**: every message's pricing from Meta is stored; the owner is alerted at 800 and 1000 free service messages per month (configurable).

## Deployment

### Render (now)

Create a **Web Service** from this repository.

| Setting | Value |
|---|---|
| Runtime | Node (22 or newer) |
| Build Command | `npm ci --include=dev` |
| Start Command | `npm run migrate && npm start` |
| Health Check Path | `/health` |

- Add the variables from `.env.example` in **Environment**. Render sets `PORT` itself.
- With `NODE_ENV=production`, `DATABASE_CA_CERT` is required: upload Supabase's CA certificate as a Render **Secret File** and set `DATABASE_CA_CERT` to its path (for example `/etc/secrets/supabase-ca.crt`).
- `--include=dev` is needed because the app runs TypeScript through `tsx`, which is a dev dependency.
- In Meta's WhatsApp configuration, set the webhook URL to `https://<your-service>.onrender.com/webhook` with your `META_VERIFY_TOKEN` and subscribe to the `messages` field.
- Orders are stored in the database (`orders` table) and the owner gets an alert for each one. Leave `SHEETS_PROVIDER` empty or set it to `database`: with `csv` the live server does not start, because Render erases its disk at every deploy.

### VPS (later)

Same commands on any Linux server with Node 22+: `npm ci --include=dev`, `npm run migrate`, then run
`npm start` under a process manager (for example PM2 or systemd) behind a reverse proxy with HTTPS.

## Project status

| Phase | Status |
|---|---|
| 0. Project setup | Done |
| 1. Webhooks, storage, owner takeover | Done, approved |
| 2. AI replies (Gemini) | Done, provisionally approved |
| 3. Debounce, one reply per turn, no-reply detection, order extraction | Done, live tests partly run |
| 4. Rule engine, mode switching, echo takeover, race guards | Done, awaiting test gate |
| 5. Owner admin commands | Done, awaiting test gate |
| 5B. Who the bot answers (saved contacts, intent check, groups, ignore list) | Built, awaiting test gate |
| 6. Orders to the sheet (outbox + CSV) | Done, awaiting test gate |
| 7. Message windows and costs | Built, awaiting test gate |
| 8. To be specified | Pending |
| 9. Go live: Claude LLM, WhatsApp owner alerts, Google Sheets, real catalogue, CA certificate | In progress: Claude provider and WhatsApp alerts built; Google Sheets, catalogue and CA certificate pending |

Live test details are in `PENDING_TESTS.md`.

## License

All rights reserved.
