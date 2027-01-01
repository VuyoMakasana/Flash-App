# Kill switches (L0.5b): how to stop one flow fast

**Who this is for:** the founder (or an on-call admin) during an incident, a test, or a launch step; and developers adding a new guarded route.

Built in #98, on the v44 `feature_switches` table. **The design was approved on 2026-11-21**, with these decisions: the admin panel only flips switches; the messages are fixed in code.

## How to switch something off (or on)
1. **Open the screen:** admin panel → **Operations → Feature switches**.
2. **Switch it:** open the switch, then choose **Switch off** (or **Switch on**). **Type a reason**: it's required, and it's kept in `admin_actions`, with the old value, the new value and your admin id.
3. **When it applies:** everywhere **within 15 seconds**, with no restart. The server you're on applies it at once.
4. **Check it:**
   - the **Effective now** column on the list;
   - or open `https://api.flashdelivery.co.za/api/status/features` in a browser. It's public and shows only on/off and the customer messages.

**If the panel or the database is down:** in Render → Flash-App → Environment, set **`FEATURE_<KEY>=off`** (for example `FEATURE_CARD_PAYMENTS=off`).
- It always wins, even over the panel.
- **It needs a restart** (about a minute of cold start).
- Remove the variable to hand control back to the panel. The panel's "Effective now" column shows when a switch is forced off this way.

## What each switch stops, and what customers see
| Switch | Stops | Message (fixed in code) |
|---|---|---|
| `card_payments` | `POST /api/payments/initialize`, `POST /api/payments/charge-saved-card` | "Card payments are paused for a few minutes. Nothing has been charged, and your cart is saved. Please try again shortly." |
| `new_orders` | `POST /api/orders` | "Flash isn't taking new orders right now. Your cart is saved. Please try again a little later." |
| `cash_orders` | `POST /api/payments/cash-on-delivery` | "Cash isn't available right now. Please pay the delivery fee by card." |
| `driver_payouts` | `PayoutService.processRequestedPayout` itself (so the L3 nightly transfer and any future caller); driver withdrawals are permanently refused anyway (FI-086). **Since Stage 0 PR 6 it also guards the two driver bank-registration routes** — `POST /api/drivers/bank/verify` and `POST /api/drivers/bank/save` — because `/bank/save` creates a **real Paystack transfer recipient** on production's **live** key. Those two were ungated while the bank dropdown was empty, and PR 6 fixed the empty dropdown (`getBankList`'s `south_africa` underscore), so the guard went on in the same PR. The switch is **off in production**, so nothing changed for drivers. | "Payouts are paused for now. Your earnings are safe and will be paid when payouts resume." |
| `store_portal_writes` | Every store-portal write to inventory, staff, the store's Feed posts (`/api/store-feed`), the shop profile (`/api/store-profile`: address, description, the pickup pin, logo, cover photo) and **where the store is paid** (`POST /api/store-payout`, Stage 0 PR 6 — the retired `/api/store-banking` page it replaces no longer exists). **Reading** is never refused — not the shop profile, and not the payout destination — so an owner can still see where their shop is, and which account their money goes to, during maintenance | "Store settings are read-only for a few minutes while we do maintenance. Orders still work as normal." |
| `signups` | `POST /api/auth/user/register`, `POST /api/auth/driver/register`, `POST /api/store-onboarding/apply`, and **new** accounts through Google/Apple sign-in (existing accounts still sign in) | "New sign-ups are paused right now. Please try again later." |
| `premium` | `POST /api/subscriptions/premium/purchase`, `…/purchase-with-card` | "This feature isn't available yet." |
| `boosts` | `POST /api/boost/purchase`, `POST /api/boost/promotions` | "This feature isn't available yet." |
| `driver_free_month` | **Not a route guard.** New free first months for drivers (`services/driverFreeMonth.js`). Months already granted run out normally. Since v50 (2026-12-21) it is a row in the table, seeded **on**, so the panel shows and flips it; `FEATURE_DRIVER_FREE_MONTH=off` still works. With no row it is **on**. | None (nothing is refused) |
| `feed` | The customer Feed (Feed phase 1): like, comments (read and write), report a post or comment, block a comment's author. `GET /api/feed` is **not** refused: while the Feed is off for a customer it answers an empty page with `feed_enabled: false`. **Seeded off by v50, and it fails closed.** While it's off, customers on the preview list (`FEED_PREVIEW_USER_IDS` in Render: customer account ids, comma-separated) still see and use the Feed. `FEATURE_FEED=off` shuts out the preview list too. Not affected: Blocked accounts (list and unblock), deleting your own comment, and stores writing posts (`store_portal_writes` covers those). | "This feature isn't available yet." *(wording not yet founder-approved)* |
| `partner_stores` | **Not a route guard anywhere a customer reads** (a 503 would break the whole catalog) — **with one deliberate exception, added in Stage 0 PR 6: the whole `/api/store-payout` router**, the read included (founder gate A, 2026-12-27). A 503 there breaks nothing a customer can see, and the alternative is unacceptable: production's Paystack key is **live**, so without the guard a real shop owner could register a real bank account as a **live** Paystack subaccount months before Flash is ready to pay anyone. It fails closed, so a missing row or a failed check also refuses. The portal's "Get paid" nav entry is hidden until `GET /api/status/features` says the switch is on (gate C), which is UX only — the router is the boundary. It is the one switch that stops the whole partner-store side: while it is off, a partner store's **products, store page and Feed posts** are left out of every customer-facing read — the catalog (`/api/inventory`), the public store directory and detail page (`/api/stores`), and the customer Feed (`/api/feed`, including the product cards tagged on a post) — and its products are **refused at checkout** with the ordinary "no longer available" message, exactly the way a suspended store's already are. **Flash Closet keeps selling exactly as today** in every state of this switch: it is `is_flash_owned`, which is never filtered. Seeded **off** by v54, and it **fails closed**: no row, a cold start or a failed check all mean off. **Not affected:** the store portal (a partner store always sees its own products — the portal owns its own store-scoped queries), the admin panel, orders already placed, tracking, chat and returns. **The split at payment time (Stage 0 PR 7) is reached only through a partner-store order**, which cannot exist while this switch is off -- checkout refuses partner-store products with the ordinary "no longer available" message -- so no order on production today carries a split, and a Flash-owned order's charge is byte-for-byte what it was before (no `subaccount`, no `transaction_charge`, no `bearer`), which is pinned by a test. **Partner-store orders are card-only whatever this switch says** — that guard is deliberately unconditional (FI-312, `services/partnerStores.js`). **Since Stage 0 PR 8, the switch being ON is necessary but not sufficient:** a partner store is still left out of all four reads until **all five gates** hold (a location, an active subaccount, an acceptance of a **non-draft** agreement version, 3+ active non-coming-soon products, and Flash's test-order mark — `services/storeGates.js`). A live store that loses a gate is hidden automatically and `store_gate_lost` says so; **orders already placed are unaffected**. Flash Closet is exempt from all five. The one exception to "no customer sees it" is a **test window**: one admin-named customer account, for 60 minutes, on one store at gates 1–4, so the test order that satisfies gate 5 can be placed at all. | "This feature isn't available yet." *(never shown: this switch refuses no route. The partner-store refusal a customer can really see is the card-only one — "This shop takes card payments only. Nothing has been charged — please pay by card.", founder-approved 2026-12-27)* |

### The one cost of how partner stores are told apart (written down deliberately)

`stores.is_flash_owned` (v54) is never read as a bare column: `services/partnerStores.js` reads the row as JSON, so every query works whether or not v54 is applied, with no cache and no deploy-order hazard. **An unknown value means FLASH-OWNED** — the opposite default to `coming_soon`'s, and chosen so that behaviour before v54 is exactly today's (before v54 no partner store can exist, and the opposite default would empty the whole catalog and stop every checkout if v54 were rolled back).

**The cost:** if v54 were **rolled back while a partner store existed and was approved**, that store's orders would become cash-payable again, because the flag that makes them card-only would have gone with the column. It cannot happen today — no partner store is approved, and the rollback drops `store_subaccounts`, so no store could be paid at all — and PR 7's split builder has its own independent requirement of an **active subaccount**, so routing a partner store's money needs two separate facts to be true. Recorded here and in the design record §3 so the trade-off is on the record rather than in someone's head.

**How a refusal looks:** `503`, with `Retry-After: 300` and `{"error": "<message>", "code": "FEATURE_OFF", "feature": "<key>"}`. Today's apps show the `error` text in their alert.

### Before `partner_stores` is switched on — the checklist

Flipping this switch is the moment partner shops become visible to customers. Everything below must be true first; each line says who owns it.

1. **FI-326, the agreement's recovery clause.** A hard gate, and already enforced in code: `services/storeAgreement.js` holds the current version as a **draft**, and a draft satisfies no gate, so no partner shop can be visible until a real version is published. *Founder/legal.*
   - The draft's clause 5 (point 2) still says a shop owes "the item value refunded". The rule that was built (FI-412) is the shop's **share** of the refunded goods: the item value less Flash's commission, and nothing for a delivery or goodwill refund. The published version must say the same.
2. **What a shop owes after a refund must be right, because the shop is told the amount.** Three parts:
   - ~~FI-412, what a part refund records~~ **Done (PR #192).**
   - **FI-415, a refund that fails and is sent again is recorded twice.** Not built yet. *One small PR, next.*
   - **FI-416, an admin screen to mark a shop's debt as recovered or written off.** Not built yet. Without it, a shop that has paid is told every Monday that it still owes the money. *One small PR.*
3. **The five gates are the real door, not this switch.** With the switch on, a partner shop is still invisible until all five hold (`services/storeGates.js`). So flipping it does not in itself make any shop visible — which is why the announcement below never tells a shop it is live unless it is.
4. **Payouts open with it.** The whole `/api/store-payout` router answers `503` while the switch is off, and production's Paystack key is **live**: once the switch is on, a shop owner registering a bank account creates a real subaccount against a real bank account. That is the intended behaviour at that point, and the reason the router is guarded until then.

### Straight after `partner_stores` is switched on

1. **Send the announcement — FI-404.** Two portal screens promise it in writing: "we'll email you the day it goes live" and "we'll email you when you can add your bank account". In the admin panel, open **Store Review**, press **Preview** in "Tell shop owners that partner shops are open", read what it says, then **Send to these shops**. Only owners get it, each shop gets it once, and the version matches what is true for that shop. *Founder.*
   - It comes **after** the switch on purpose. While the switch is off it refuses, because every sentence in it would be false.
   - It uses the same 60-a-day email budget as the admin alerts, and sends to everyone or to nobody. If the preview says the budget is too low, send it the next day, early.
   - If a shop could not be reached, the page names it. Preview and send again, and only those shops are emailed.
   - It is sent once per shop, so a shop that goes live later gets no second email (FI-413). Tell that shop by hand.
2. **The Monday shop email starts by itself.** Every Monday at 08:00 SAST each approved partner shop that had orders, or a refund recorded as owed, gets last week's figures. It leaves at least 20 of the day's 60 emails for alerts. At two people per shop that is **about 20 shops**: past that, some shops are skipped each Monday, the evening digest says how many, and those go first the next Monday. When Flash nears 20 partner shops, raise the email plan and the limit.

## Never blocked by any switch
These keep working even with every switch off, because blocking them would strand money or trigger auto-cancels and refunds:
- Paystack **webhooks**;
- payment **verification**;
- **reconciliation**;
- **refunds**;
- **cash OTP** (send, read, confirm, fail);
- **cancellations**;
- **store order handling** (accept, reject, mark ready);
- driver status updates on orders in progress;
- login and token refresh.

`tests/unit/featureSwitchGuards.test.js` proves both lists on the real Express app.

## If the database can't be read
- **The last known values are kept**, and the read is retried 15 s later.
- **On a cold start with no value,** money-moving switches **fail closed** (`driver_payouts`, `premium`, `boosts`), and so does `feed` (a new public surface stays hidden until it is known to be on). The rest **fail open**, so customers can still order.

## For developers
- **Guarding a route:** `requireFeature('<key>')` from `middleware/requireFeature.js`, placed after auth. Add the route to the tables above and to `GUARDED` in `featureSwitchGuards.test.js`.
- **Never** put it on anything in the never-blocked list.
- **A new switch key needs a migration:** the table's CHECK lists the allowed keys (v44's 8, plus `feed` and `driver_free_month` since v50, and `partner_stores` since v54 — 11 in all). It also needs the key in `KEYS`, `MESSAGES` and (if it must fail closed) `FAIL_CLOSED` in `services/featureSwitches.js`, or the panel lists the row but cannot flip it — that was FI-372, fixed in Stage 0 PR 4.
- **The partner-store filter is its own:** `customerStoreFilterSql()` (`services/partnerStores.js`), ANDed into the existing "this store is live" clause in `models/Inventory.js`, `models/Store.js`, `models/Order.js` and `models/Feed.js`. Always resolve it **before** opening a transaction and pass it in: the switch read is cached for 15 s, but the one call in 15 s that does reach the database would need a second pool connection.
- **The Feed guard is its own:** `requireFeedAccess()` (`middleware/requireFeedAccess.js`) instead of `requireFeature('feed')`, so the preview list gets through. It answers the same 503.
