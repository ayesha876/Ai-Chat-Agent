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
| Phase 2 | **Provisionally approved.** Fully approved only after P2 tests below pass |
| Phase 3 | Awaiting test gate approval. Live tests P3 below are pending |

## The pending tests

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
6. Tell Claude: "run the pending tests" (or paste `pending-results.md`). Claude reviews each reply by
   hand as well, because the automatic language check is a heuristic.

To check the script itself without spending quota: `SAMPLE_CHATS_LLM=mock npx tsx scripts/sample-chats.ts B1,O1,N1`.
