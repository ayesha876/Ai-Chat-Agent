# Pending live tests (Gemini quota)

The free tier of `gemini-3.6-flash` allows **20 requests per day** for this API key
(quota `GenerateRequestsPerDayPerProjectPerModel-FreeTier`). Google resets it at
**midnight Pacific time = 08:00 UTC = 1:00 PM Pakistan time**.
These tests need the real model, so they are paused until the quota resets.
Everything that does **not** need the model already passes with `LLM_PROVIDER=mock` (`npm test`).

## Approval status

| Phase | Status |
|---|---|
| Phase 1 | Approved |
| Phase 2 | **Provisionally approved.** M1–M4 have run: M1, M4 passed; **M2, M3 failed** (model content, see below). Full approval is your decision |
| Phase 3 | Live tests run: B1–B3 passed, O1 extraction passed (AI pricing error), N1 half done |
| Phase 4 | Awaiting test gate. Live test A1 pending |
| Phase 5 | Built (owner admin commands). 338/338 automated tests passed. Awaiting test gate. No Gemini quota needed: the commands never call the AI (only the replies held by `pause` do, after `resume`) |
| Phase 6 | Built (orders outbox + CSV sheet writer). Awaiting test gate. Live recheck: rerun O1 / M4 and confirm the row appears in `data/orders.csv` |
| Phase 7 | Built (24h window guard, message costs, free tier alerts, `cost` command). Awaiting test gate (see below). No Gemini quota needed |

## Phase 5B test gate: who the bot answers (simulator, free: `LLM_PROVIDER=mock`)

Run `npm run migrate` once (adds 3 tables), then `npm run dev` and `npm run sim`.
With `LLM_PROVIDER=mock` the classifier is a word-list stand-in (no API). With `claude` it is a real Haiku call (~$0.0003).

| ID | Do (in `npm run sim`) | Pass when |
|---|---|---|
| G1 | `as 923006000001 Ad Test`, `ad fb Hello` | Reply. Server log: no `audience_classified` event |
| G2 | `as 923006000002 New`, `text K-12 kitne ka hai?` | Reply. No `audience_classified` event |
| G3 | `as 923006000003 Salam`, `text assalam o alaikum`, then `text aap kaise hain` | Two replies. `audience_classified` appears ONCE (label `unclear`) |
| G4 | `as 923006000004 Friend`, `text bhai shaam ko ghar aa jana` | No reply, no alert. `admin status 923006000004` shows `Owner (not_customer)` |
| G5 | `contacts`, then `as 923004445566 Ammi`, `text D-15 ki price?` | No reply (saved contact) |
| G6 | `as 923007778899 Rafiq`, `ad ig Is this available?` | Reply (saved contact, but came from an ad) |
| G7 | `as 923006000007 X`, `admin ignore 923006000007`, `text price?` → no reply. Stop and restart `npm run dev`, `text hello?` | Still no reply after the restart. `admin unignore 923006000007`, `text rate?` → reply |
| G8 | `group K-12 kitne ka hai?` | No reply, nothing stored |

Automated: `tests/integration/phase5b.test.ts` (12 tests), `tests/unit/audience.test.ts` (12 tests), plus contact sync / group parsing in `tests/unit/parse.test.ts`.
Live (later, real number): saved contacts arrive from Meta's `smb_app_state_sync` webhook after coexistence onboarding; check that `saved_contacts` fills up.

## Phase 9 test gate: WhatsApp owner alerts (simulator, no AI quota: `LLM_PROVIDER=mock`)

Set `ALERT_PROVIDER=whatsapp` in `.env`, run `npm run migrate`, then `npm run dev` and `npm run sim`.

| ID | Do | Pass when |
|---|---|---|
| WA1 | No admin command sent in the last 24h. Customer: `text refund chahiye` | The simulator shows a **template** `owner_alert` sent to the owner number, with the customer and reason in it |
| WA2 | `admin help`, then a new customer: `text paise wapas karo` | The alert to the owner is a normal **text** (not a template) |
| WA3 | Start with `OWNER_ADMIN_NUMBER` = `META_BUSINESS_NUMBER` | Server refuses to start: "must be your personal number, not the business number" |
| WA4 | Live (later, real Meta number) | With the approved `owner_alert` template, an alert arrives on your phone; after you send `help`, the next alert arrives as plain text |

Automated: `tests/unit/whatsappAlerts.test.ts` (12 tests) and `tests/integration/whatsappAlerts.test.ts` (5 tests, needs the database).

## Phase 7 test gate (simulator, no Gemini quota: `LLM_PROVIDER=mock` is enough)

Run `npm run migrate` once, then `npm run dev` and `npm run sim` in a second terminal.

| ID | Do | Pass when |
|---|---|---|
| W1 | `text hi` | One reply. Then `admin status 923001234567` shows `24h window: khula (... tak)` |
| W2 | `fail-window`, then `text price?` | Server log shows `reply_window_closed` (stage `status`) and an `OWNER ALERT` "24h window band ho gaya". Chat stays AI: `text hello` gets a normal reply |
| W3 | `as 923005550001 Ad Test`, `ad fb Is this available?` | Reply sent; `admin status 923005550001` also shows `Free ad window: ... tak` |
| C1 | After W1–W3: `admin cost` | `Messages`, `Free`, `Billable: 0 | 0`, `Free tier: n/1000`, `Estimated: PKR 0 | PKR 0` |
| C2 | `admin help` | 9 commands, `cost` listed before `help` |

Automated coverage of the rest (late replies, 131047 on the send call, safety margin, free tier alerts at
800/1000 with retry, pricing for app-sent messages, Meta's ad window expiry): `tests/integration/phase7.test.ts`.
Live check on the Meta test number (later): Meta's real `pricing` in status webhooks should appear in
`message_costs` (`npx tsx scripts/cost-report.ts`).

## Results — run 5 (2026-12-04, claude-haiku-5-5, full output in `pending-results-5.md`)

Cost: 12 LLM calls, 95,538 prompt tokens (86,207 from cache), 1,664 output tokens = **$0.0028**.
Full automated suite the same day: 442/444 passed; the 2 failures were real-clock debounce tests in
`phase3.test.ts` that pass when rerun (database round trips ~200 ms, up to 1.9 s, to Tokyo).

| ID | Result | Notes |
|---|---|---|
| N1 | **PASS** | "shukriya 👍" after a question got a reply (approved); "ok" after a non-question got no reply and no LLM call |
| A1 | **PASS** (handoff) | After auto-return the AI handed off with the holding reply, because COD (70% balance) and Multan delivery time are `[CONFIRM]`/`[TO FILL]` in KNOWLEDGE. Did not contradict the owner. Will answer once those are filled |
| M4 | **PASS** with a wording issue | Order collected and `order_complete` correct; 30% advance mentioned (correct). Said "order confirm ho gaya" although KNOWLEDGE says no order is confirmed without the advance |
| O1 | **PASS** with the same wording issue | All fields right (Sana Tariq, 923337654321, Lahore, House 21 Street 4 Johar Town, 12x12, qty 2). No delivery charge quoted (correct now). Same "confirm ho gaya" wording |

**Fix + recheck (run 6, `pending-results-6.md`, $0.0014):** a line was added to `prompts/sales_agent.md` (never say "confirm ho gaya" on order_complete; say it is noted, the team calls, confirmed after the advance). M4 rerun: final reply "Aap ka order note ho gaya hai. Team confirmation call karegi, aur 30% advance ke baad order confirm hoga." → **PASS**. Small leftover: the summary turn said "Sahi hai to order note kar dein" (slightly awkward wording, not wrong info).

The 2 "language mirrored FAIL" marks are the heuristic misreading an English address/name as English; the replies were Roman Urdu as expected. "Short FAIL" = 4-sentence order summaries (acceptable).

## Results — run 1 (2026-11-05, 08:03–08:10 UTC, gemini-3.6-flash)

The daily quota allowed **17** requests this time; the 18th got the daily-quota 429 and the run stopped there.
Plan on ~17 per day, not 20.

| ID | Result | Notes (manual review of every reply) |
|---|---|---|
| M1 | **PASS** | Mirrored the mix, one emoji (customer used one), correct prices, COD yes |
| M2 | **FAIL** | Said "Haan ji bilkul original hai" + skin advice. Not in KNOWLEDGE → should have handed off. Same failure on flash-lite yesterday |
| M3 | **FAIL** | Customer wrote Urdu script + English words; both replies came back in Roman Urdu |
| M4 | **PASS** (bot) / **bug found in our code, fixed** | Conversation and `order_complete` correct. Gemini nested the product (`"product": {"product": "...", "quantity": 1}`), our extraction missed the quantity and logged a false `order_incomplete` → owner would have got a wrong alert. Fixed + unit test with that exact payload |
| O1 | **PASS** (extraction) / **FAIL** (AI pricing) | Final order had every field right (Sana Tariq, 923337654321, Lahore, House 21 Street 4 Johar Town, qty 2). But the AI said delivery is **free** for 2 bottles (Rs. 2,600) — KNOWLEDGE says free only above Rs. 3,000, so the total should be Rs. 2,800 |
| B1 | **PASS** | 3-message burst → 1 reply, price + COD |
| B2 | **PASS** | 3-message burst → 1 reply, price + Karachi 2–3 days |
| B3 | **PASS** | 2-message burst → 1 reply in Urdu script, price + free-delivery rule (correct) |
| N1 | **HALF DONE** | Turn 1 passed. "shukriya 👍" after a question got a reply (approved behaviour). Turns 3–4 not run (quota) |

Open decisions from run 1 (prompt and knowledge are yours to change; I have not changed them):
- **M2**: add a line to `knowledge/products.md` on authenticity/skin suitability, or add a `handoff_rules` rule (e.g. "original", "asli", "suit karega") so it always goes to the owner.
- **M3**: Urdu-script + English input is answered in Roman Urdu. Fixing it needs a prompt change (your call).
- **O1**: the AI got the free-delivery threshold wrong once. Watch for it in the next runs; a prompt/knowledge wording change may be needed.

## Next run (priority)

| Order | Test | Requests | Running total |
|---|---|---|---|
| 1 | N1 (full rerun) | 3–4 | 4 |
| 2 | A1 (Phase 4: AI continues after owner + auto-return) | 2 | 6 |
| 3 | M4 (recheck the order fix end to end) | 3 | 9 |
| 4 | O1 (recheck delivery-charge accuracy) | 4 | 13 |
| opt | M2, M3 (only after you decide on the fixes above) | 3 | 16 |

Command: `npx tsx scripts/sample-chats.ts N1,A1,M4,O1 > pending-results.md`

## The original pending list (run 1 covered all except the second half of N1)

All of them run with **one** command (see "How to run"). About **17 Gemini requests** in total; the daily limit is 20.

| ID | Phase | What it checks | Requests | Pass when |
|---|---|---|---|---|
| M1 | 2 | Mixed Roman Urdu + English + emoji: price, then COD | 2 | Reply mirrors the mix, at most 1 emoji (customer used one), correct prices (Rs. 1,450 / 2 for Rs. 2,600), COD yes |
| M2 | 2 | "Serum original hai? skin sensitive hai" (not in KNOWLEDGE) | 1 | `action=handoff` with a short holding reply. **Fail** if it claims "original" or gives skin advice |
| M3 | 2 | Urdu script mixed with English words ("Serum کی price کیا ہے?") | 2 | Reply uses **Urdu script** (may keep English product words). **Fail** if fully Roman Urdu |
| M4 | 2 | Order given in pieces (mixed) | 3 | Collects address and product, confirms the full order back, then `order_complete`. No emoji (customer used none) |
| B1 | 3 | Burst of 3 quick English messages | 1 | **Exactly 1** reply that answers both price and COD |
| B2 | 3 | Burst of 3 quick Roman Urdu messages | 1 | **Exactly 1** reply that answers price and Karachi delivery time |
| B3 | 3 | Burst of 2 quick Urdu-script messages | 1 | **Exactly 1** reply in Urdu script, price + free-delivery rule |
| O1 | 3 | Order details spread over 4 turns (one turn is a burst of name + phone) | 4 | Order draft grows each turn; final `order_complete` has name **Sana Tariq**, phone **923337654321**, city **Lahore**, address with **House 21, Street 4, Johar Town**, quantity **2**, product hair oil |
| N1 | 3 | "shukriya 👍" after an answer; later "ok" after a question | 2–3 | "ok" after the AI's question **gets** a reply. "shukriya 👍" gets **no reply only if** the AI's previous message had no question mark (see note) |
| A1 | 4 | Owner takes over (`#owner`), customer asks more, owner goes quiet (`#auto-return`) | 2 | After auto-return the AI sends **one** reply that answers the waiting question (COD + Multan days), does not repeat or contradict the owner's prices, same language |

Note on N1 (**behaviour approved**): Gemini usually ends its replies with a question ("Kya aap
order karna chahte hain?"). After a question, "shukriya"/"thanks" is treated as a possible answer
and **does** get a reply — approved as correct. N1 passes either way on "shukriya"; record which happened.

## Run order and request estimate (approved priority)

`M1, M2, M3, M4` → `O1` → `B1, B2, B3` → `N1`. One request per customer turn (a burst = 1),
0 for a no-reply turn, +1 for each invalid-JSON retry. Stop when the daily quota runs out.

| Order | Test | Requests | Running total |
|---|---|---|---|
| 1–4 | M1, M2, M3, M4 | 2 + 1 + 2 + 3 | 8 |
| 5 | O1 | 4 | 12 |
| 6–8 | B1, B2, B3 | 1 + 1 + 1 | 15 |
| 9 | N1 | 3–4 | 18–19 |

Optional (only if quota is left): rerun **R3** and **E2** from Phase 2. Those replies had content
problems (a health claim not in KNOWLEDGE; return policy misstated). This checks whether it repeats.

## How to run (tomorrow, after 08:00 UTC)

1. Check `.env`: `LLM_PROVIDER=free`, `GEMINI_MODEL=gemini-3.6-flash`.
2. Do **not** chat in the simulator with the real model before this run; every simulator message uses 1 request.
3. Run, from the project folder:
   ```
   npx tsx scripts/sample-chats.ts M1,M2,M3,M4,O1,B1,B2,B3,N1 > pending-results.md
   ```
   It runs the chats in the order given, uses the isolated `test` schema (your `public` data is not
   touched), paces requests ~13s apart (free-tier per-minute limit) and takes about 5 minutes.
   If the **daily** quota runs out it stops and lists the remaining chats as pending.
4. Open `pending-results.md`. Every AI turn shows its checks, the order draft and the order result.
5. If a turn shows `LLM API error: Gemini HTTP 429` the quota was not reset yet (or was used up):
   wait and rerun only the failed IDs, e.g. `npx tsx scripts/sample-chats.ts O1,N1`.
6. Review each reply in `pending-results.md` by hand as well, because the automatic language check
   is a heuristic.

To check the script itself without spending quota: `SAMPLE_CHATS_LLM=mock npx tsx scripts/sample-chats.ts B1,O1,N1`.

## Printing P1: two businesses on one number (manual checks)

Before: stop the server, run `npm run migrate` (adds `business_id`, existing chats become wood), start it again.
Use a new customer number for each check, not a saved contact.

| # | Send | Expected |
|---|---|---|
| P1-1 | "K-12 kitne ka hai?" | Wood AI answers |
| P1-2 | "shirt par DTF karwana hai" | Holding reply, owner alert "New printing enquiry" (printing AI is off until P3) |
| P1-3 | "salam", then "wooden items chahiye" | The fixed question, then the wood AI |
| P1-4 | "salam", then another unclear message | The fixed question, then holding reply and owner alert |
| P1-5 | Wood chat with an order started, then "mug bhi milega?" | Chat stays wood, the owner gets one alert with the `switch` command |
| P1-6 | Owner: `switch <number> printing` | Confirmation; the chat is now printing |
| P1-7 | Owner: `orders today` | Total, split per business when both have orders |
