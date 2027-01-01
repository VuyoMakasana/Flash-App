# Partner stores, Stage 0 — design record (December 2026)

**Date:** 2026-12-27. **Branch:** `docs/stores-stage0-design`, from `main` at `a824012`. **PR 1 of 14.**
**Type:** documentation only. No code, schema, setting or behaviour was changed by this PR. No production, Render, Supabase or Paystack access was used.

This is the decided design for **Stage 0** of partner stores: everything that must exist before a single partner store sells anything. It supersedes the Stage 0 sketch in [`STORES_MULTITENANT_AUDIT_DEC_2026.md`](STORES_MULTITENANT_AUDIT_DEC_2026.md) §8.3 and records the founder's decisions of **2026-12-27**.

**Stage 1 (the multi-store cart) is not in scope here** and is untouched. A basket with items from more than one store is still refused at checkout, exactly as today.

---

## 0. The non-negotiable rule

> **Flash never receives, holds or pays out a partner store's money.**

Card payments for partner-store items use **Paystack Transaction Splits with one subaccount per store**, so the store's share settles straight to the store's own bank account. Flash receives only its commission and the delivery fee.

**No transfer recipients. No "Flash collects, then settles."** The existing store-banking page (which registers a Paystack *transfer recipient*, i.e. "Flash pays the store later") and the orphan settlement tables are the wrong design and are retired by §6 below. **Flash Closet — Flash's own stock — is unchanged in every respect.**

---

## 1. Production facts this design is built on

Checked read-only by the founder, 2026-12-27. Recorded here because several decisions depend on them.

| Fact | Value |
|---|---|
| Flash Closet store id | `91fff27c-c2bb-4f06-8147-c72cb9f8db7a` |
| Its coordinates | `lat -33.884221`, `lng 25.5853185` — **identical to `FLASH_STORE_LOCATION`** (`utils/geoBoundary.js`) |
| Its state | `approved`, 3 active products |
| Other stores | `E2E TEST STORE` (**suspended**) and `zara` (**rejected**) — neither has a location or any products |
| **Partner stores approved for sales** | **none** |
| `commission_rates` | exactly one active `global` row, **`0.1000`** (10%) |
| Paystack account | **LIVE and South African.** Confirmed by a real R400 card order charged and refunded on 2026-12-23, and by Paystack support |

**Correction to the December audit.** That audit states `/banks` returns 502 on "production's `sk_test_` Paystack key" (§2 step 6, S-10, and `roleNav.js`'s own comment). **That is stale.** Production's key is live. The audit has been corrected in this PR; `roleNav.js`'s comment is corrected in PR 6, where the page it describes is retired. The live key is why PR 6 can actually ship — but `GET /bank?country=south_africa` is still proven in **test mode** first (§7), because a bank dropdown that returns nothing makes the "Get paid" step a dead end.

**No partner store may be approved for sales until** PRs 2 (FI-094), 4 (card-only) and 7 (split payments) are live **and** the store-agreement recovery clause exists (FI-326). That is a hard gate, enforced in code by PR 8.

---

## 2. The architectural decision, and the 7 framework questions

The decision is narrower than Stage 1's: **how Flash tells a partner store from its own stock, and how a store's money is routed without Flash ever touching it.** Concretely — a `stores.is_flash_owned` flag, a `store_subaccounts` table, and a Paystack split built at payment time.

### Why a flag and not a UUID

Three ways to answer "is this a partner store":

| | How | Verdict |
|---|---|---|
| (1) Hard-code `91fff27c-…` in app code | a constant compared at each site | **No.** Spreads a production UUID through the cash guard, the split builder and the approval gate; a fresh database or a second Flash-owned store breaks it silently. |
| (2) **`stores.is_flash_owned` boolean** | one column, seeded `true` for Flash Closet, default `false` | **Chosen.** One source of truth, answerable in SQL, never editable in the admin panel. |
| (3) Derive from `paystack_subaccount_code IS NOT NULL` | "has a subaccount ⇒ partner" | **No.** Conflates two different facts. A subaccount mistakenly attached to Flash Closet would silently route Flash's own takings to it — a money bug with no other guard. |

The split builder additionally refuses to split when there is no **active** subaccount, so routing requires **two** independent conditions to be true, not one.

### The 7 questions

**1. What business problem does this actually solve?**
A shop owner can today apply and be approved, but cannot be paid, cannot set their own shop location, and their items would land in a cash order the driver collects on their behalf. Flash therefore cannot onboard one real partner store. This makes the store the merchant of record for its own goods: the customer's card is split at Paystack, the store's share settles to the store's own bank, and Flash receives only commission plus the delivery fee.

**2. Why is this better than extending the current design?**
It *is* the extension. The current design (`store_transfer_recipients` plus the orphan `settlement_*` tables) is "Flash collects, then pays out" — precisely what the rule in §0 forbids. Splitting at the gateway removes Flash from the money path instead of adding controls around holding it. Flash Closet's path does not change at all: a Flash-owned store has no subaccount, so no split is built, and today's single-transaction flow runs untouched.

**3. What trade-offs does it introduce?**
- **Commission freezes at payment time, not completion,** for partner stores. Unavoidable: the split is decided when the charge is created. Flash Closet keeps completion-time stamping. Two timings for one column — documented in §5.2 and in the code.
- **Flash carries real recovery risk.** A refund on an already-settled split, and *every* chargeback, is debited from Flash. Code can record what a store owes; only the agreement can recover it (FI-326).
- **Paystack's fee is not refunded,** so a full refund still costs Flash the original fee. Priced into the commission (§5.4).
- **A manual step Flash cannot remove:** every subaccount needs verification in the Paystack dashboard.
- **One more flag to get wrong.** Mitigated as described above.

**4. How does it behave at two stores?**
Exactly as at one. Each store has at most one active subaccount (partial unique index), each order has one `store_id`, each split names one subaccount. Two stores means two independent rows and two independent splits — nothing shared, nothing ordered. Store isolation is unchanged: every store route still takes the store from the login token, never from the request.

**5. How does it scale to thousands?**
The code does not change shape: one indexed row per store, one subaccount code read inside the payment transaction. The limits are operational — dashboard verification and an R3 account check per store, both Flash's responsibility — so onboarding effort grows linearly with store count while the code does not. **Paystack's subaccount and split limits are unverified** (Paystack did not answer); §7 records whatever the API enforces.

**6. How hard would it be to migrate away later?**
Moderate and additive. `store_subaccounts` is a new table; stopping splits means not sending the `subaccount` field, and the transaction shape reverts to today's. Payments already split cannot be unsplit, only refunded. `store_transfer_recipients`' row history is kept, never deleted, so the old design stays readable.

**7. Easier or harder for future developers?**
Easier. Today "which store owns this money" is implied by code comments saying there is no multi-vendor concept, next to a `stores` table full of partner-store columns. After this there is one boolean for "is this Flash's own stock", one table for "where does this store's money go", and one function for "what is Flash's cut of this order". The genuinely confusing part — two commission timings — is the honest cost, and it lives in one place.

---

## 3. What changes, and what stays exactly the same

**Customers.** Nothing until the founder switches `partner_stores` on. While it is off — and it **fails closed**, so no row also means off — partner-store products are filtered out of `/api/inventory` and `/api/storefront` exactly as a suspended store's are today. Once on: products show which shop they come from, a shop page exists, and partner items are **card-only**, refused server-side with a plain message. *Unchanged:* prices, the delivery fee (R90 / R180), cart, checkout, tracking, returns, the Feed **for Flash's own stock**.

> **Corrected 2026-12-27, reviewing PR 4's plan.** "the Feed" above was wrong as an unqualified claim, and the founder caught it: `models/Feed.js` carries its own copy of the "store is live" condition for feed posts, and the `feed` switch is **on** in production. Without the same partner condition there, a partner store's posts — and the product cards tagged on them — would have reached customers while `partner_stores` was still off. PR 4 therefore filters **four** customer-facing reads, not three: the catalog, the storefront, checkout and the Feed. A test pins each, and removing the Feed one was confirmed to fail that test.

**Flash Closet.** Nothing, deliberately, and this is the most-tested claim in the whole stage. Seeded `is_flash_owned = true`; no subaccount; no split; cash still available; commission still stamped at completion. *The one risk* is PR 2 reading `stores.lat/lng` instead of the constant. Production's row is identical to `FLASH_STORE_LOCATION` (§1), so it is a no-op.

> **Corrected 2026-12-27, when PR 2 was built.** The Flash-owned fallback described here was **not** built: it needs `stores.is_flash_owned`, which does not exist until migration v54 (PR 3), and PR 2 carries no migration. **Any** store with no coordinates has its orders refused. Hard-coding Flash Closet's UUID in PR 2 is what §2 below argues against, and falling back for every store would have preserved FI-094 for partner stores. The reachable consequence — an admin can blank `stores.lat/lng`, and after PR 2 that stops every checkout from that store — is covered by an instant `store_location_missing` alert (store id and admin link only) and recorded as **FI-371**, to be fixed with PR 9.

**Drivers.** The pickup point becomes the store's own location instead of always Flash Closet's. For a Flash Closet order that is the same coordinate. *Unchanged:* **the driver app is not touched at all — no driver OTA in this stage**; auto-match's logic; the 75% payout rule; the stop flow. *Risk:* an order for a store with no coordinates would send a driver nowhere — prevented by refusing such an order at creation and by the approval gate making a location mandatory.

**Stores.** Gain: their own location, logo, banner and description; a bank account that becomes a Paystack subaccount; a versioned agreement; a 6-step checklist and a live review status; per-order money. *Unchanged:* login, roles and RBAC, inventory, the Feed, the 15-minute acceptance countdown and new-order email (FI-313), analytics, suspension behaviour. *Goes away:* the transfer-recipient "Payout Details" path (§6).

**Admin.** One review screen with everything (details, map pin, products and photos, bank **last 4 only**) and Approve / Ask for changes / Reject / Suspend, each with a reason that is saved and emailed (FI-315). Approve becomes **gated** (§5.5). *Unchanged:* every other resource; `stores.new`/`delete` stay inaccessible.

**Money flow.** For a **partner** order only: `/transaction/initialize` carries the store's subaccount and Flash's cut (10% of the item value plus the whole delivery fee); the store's share settles to the store. For Flash Closet: identical to today. *Unchanged:* the driver's 75%, `DriverWallet` staging, the cancellation split policy, refund mechanics, the R100 return fee. **Nothing in Stage 0 ever transfers money to a store.**

**Database.** One reviewed migration (**v54**), additive only, applied by the founder through `PROD_MIGRATIONS.md` steps A–E. Nothing is dropped. `store_transfer_recipients` and the `settlement_*` orphans are left exactly as they are. RLS on, no policies, nothing granted to `anon` or `authenticated` (WORKFLOW rule 9).

> **How a partner store is told apart, and the one cost of it (added 2026-12-27, when PR 4 was built).** `stores.is_flash_owned` is never read as a bare column: `services/partnerStores.js` reads the store row as JSON (`to_jsonb(s) ->> 'is_flash_owned'`), the same trick `inventorySchema.comingSoonSql` uses for v49, so every customer-facing query is valid whether or not v54 is applied — no cache, no retry, no deploy-order hazard. **An unknown value means FLASH-OWNED,** the opposite of `coming_soon`'s default, because before v54 no partner store can exist and the opposite default would empty the whole catalog and stop every checkout if v54 were rolled back.
>
> **The cost, stated plainly:** if v54 were **rolled back while a partner store existed and was approved**, that store's orders would become cash-payable again — the flag that makes them card-only goes with the column. It cannot happen today (no partner store is approved, and the rollback drops `store_subaccounts`, so no store could be paid at all), and PR 7's split builder has its own independent requirement of an **active subaccount**, so routing a partner store's money needs two separate facts to be true. Also recorded in [`KILL_SWITCHES.md`](../KILL_SWITCHES.md).

**Existing orders.** Untouched. Nothing backfills, rewrites or recomputes an existing order. Every existing order's `store_id` is Flash Closet, which is `is_flash_owned`, so every flag branch takes today's path for all of them. Commission already stamped is never recalculated.

---

## 4. The store journey, as built

Plain language, mobile-first, no technical knowledge needed, friendly errors, worked examples, save-and-continue, never a dead end.

1. **Discover** — the website's "Sell on Flash" page: what it costs (a worked example at the real 10%), how they get paid (straight to their bank; Flash never holds their money), how fast (~15 minutes), one **Apply now** button. Copy in [`SELL_ON_FLASH_WEBSITE_COPY.md`](../SELL_ON_FLASH_WEBSITE_COPY.md); the website is a **separate repo** (`VuyoMakasana/flash-website-rebuild`) and is not touched from here.
2. **Sign up (~2 min)** — shop name, owner name, email, phone. Existing "set your password" email. The founder gets an **instant alert** and the application is counted in the evening digest (FI-354, PR 10).
3. **Guided setup** — one card, "Get your shop ready — X of 6 done": ① Location (address + map pin, "This is where drivers collect your orders"), ② Shop look (logo, banner, description, with a live preview of the app's shop page), ③ Get paid (bank, account number, holder name, account type, with a worked example), ④ First products (at least **3**, with photos, sizes and stock, each previewable), ⑤ Agreement (plain summary on top, full text below, one tick box, versioned acceptance with the time recorded), ⑥ Submit for review.
4. **Review (target: 1 working day)** — the store always sees its status: *"We're reviewing your shop — usually within 1 working day"* / *"Changes needed: &lt;reason&gt;"* / *"You're live"*. The founder gets one review screen with Approve / Ask for changes / Reject / Suspend, each with a reason and an email. **Approve creates the Paystack subaccount; the founder must then verify it in the Paystack dashboard** — see §7.
5. **Going live** — a "You're live on Flash" email with next steps; a shop page in the customer app (logo, banner, products, "Verified shop" badge) and the shop's name on every one of its products.
6. **Selling every day** — the existing order flow, unchanged. Every order in the portal also shows the money: item value, Flash commission, "you receive", "paid to your bank by Paystack". Returns and refunds show the request, reason and photos, and exactly how much is refunded and from where.
7. **Staying with Flash** — a weekly email (sales, best sellers, one tip), Feed posts, "coming soon" items, and one clear support contact in the portal.

---

## 5. How the money works

### 5.1 The split, per order

For a partner-store order:

```
Customer card ──► /transaction/initialize  (amount = items + delivery fee)
                   with the store's SUBACCOUNT and Flash's cut
                     │
     ┌───────────────┴────────────────────┐
     ▼                                    ▼
 Store's subaccount                  Flash's balance
 item value − 10% commission         10% commission + the whole delivery fee
 → settles to the store's bank       → driver's 75% paid from here as today
```

- **Flash's cut is a rand amount, not a percentage** of the transaction: 10% of the item value **plus the whole delivery fee**. `percentage_charge` alone cannot express that, which is why the exact API shape is the first thing §7 verifies.
- **Flash bears the Paystack fee** (founder decision 2), so the store sees a clean "you receive". In API terms that is the **`bearer` set to the main account, never the subaccount** — also verified in §7.
- **Cash never enters this flow.** Partner stores are card-only (PR 4), enforced on both the route and the model.

**As built (PR 7).** Every card path sends exactly three extra fields and nothing else:

```
subaccount:          the store's ACTIVE code (StoreSubaccount.getActiveCode)
transaction_charge:  round(itemsC x rate) + (deliveryC - premiumC)     // CENTS
bearer:              'account'                                          // explicit, never defaulted
```

`transaction_charge` is **what Flash keeps**, so the store receives `items - commission` to the cent.
Everything is integer cents: `subtotal`, `delivery_fee`, `premium_discount_applied` and `total` are
NUMERIC, which node-postgres returns as **strings**, and a non-finite value refuses rather than
silently becoming zero. The single rounding in the whole calculation is `Math.round(itemsC x rate)`
— half-up on the cent — and the service asserts the result back against `total` before sending it.

**`bearer: 'account'` is not enough on its own.** §7.2 measured that if Flash's cut is even **one
cent** below the Paystack fee, Paystack **silently overrides the bearer to `'subaccount'`** and the
store pays the whole fee. So the split is refused unless Flash's cut clears the fee, and the floor
uses the **international** rate, `ceil((0.031 x totalC + 100) x 1.15)` (founder decision), because a
foreign card pays 3.1% and Flash cannot know which card will pay until after the charge. Under
today's pricing no real order can reach that floor — the delivery floor is R65, or R48.75 with
Premium, and always exceeds the fee — so the guard is there for a future pricing change, not for
today's baskets.

**Every price modifier that can touch a partner order**, and what each does to the split:

| Modifier | Exists today? | Effect on the split |
|---|---|---|
| `store_promotions.discount_percent` | yes | **Store-funded.** It lowers the item price the customer pays, so `items` is already the discounted figure and the store simply earns less. A 100% promotion would make `transaction_charge == total` and leave the store R0.00, which Paystack accepts silently — the strict guard **refuses** it (FI-383: cap the field at 90% on the admin side). |
| Premium delivery discount | yes | **Flash-funded**, and 25% off the delivery fee, not free delivery. It comes out of **Flash's** cut: `transaction_charge` subtracts it, the store's share is untouched. |
| Promo codes, vouchers, tips | **no** — none exist anywhere in the codebase | Nothing to handle. If any is ever added, it must be subtracted from `transaction_charge`, not from the store's share, and the `total == items + delivery - discounts` assertion will fail loudly until it is. |
| The R100 return fee | yes | Charged separately from the order payment, so it never enters a split. Stores pay nothing in Stage 0 (decision 9). |
| Coming-soon products | yes | Cannot be bought, so they never reach a payment. |

**Every payment path** carries the split, because §7.2 proved it is **not sticky** to a saved card:
hosted checkout (`/transaction/initialize`), a saved card (`charge_authorization`, with the split
computed **under the same row lock** as the charge), and every retry, which recomputes and
re-attaches it. The reconciliation job never charges — it verifies a charge that already happened —
so it carries the split *check* rather than the split. There is **no Apple Pay code path** and no
`channels` parameter anywhere in the codebase; if one is added it inherits the split from the same
service, because the fields live on the body builder, not on the caller.

### 5.2 Commission timing

| Store | Rate resolved and stamped | Mechanism |
|---|---|---|
| **Flash Closet** (`is_flash_owned`) | at **completion**, exactly as today | unchanged |
| **Partner store** | at **payment**, when the split is built | `store_commission`, `commission_rate_applied`, `commission_rate_id` written then |

The completion-time stamp keeps its existing guards (`COALESCE(store_commission, $6)` in the UPDATE, and the `store_commission == null` check before it), so a partner order already stamped at payment is **never re-stamped**. That guard exists today and is load-bearing here; PR 7 adds a test that pins it.

**As built (PR 7):** the payment-time stamp uses `COALESCE(store_commission, $3)` in the same UPDATE that marks the payment paid, so it is write-once from either end — whichever of payment or completion arrives first wins, and a later commission-rate change can never rewrite what the customer already paid.

### 5.2a The check after the payment

The money has already moved by the time `verify` returns, so this check **never refuses anything**:
it only observes, and the payment completes either way. What it compares, with `Number()` on every
value (Paystack returns `fees_split.*` as **numbers** and echoes `params.*` back as **strings**):

| Sent | Compared against |
|---|---|
| `transaction_charge` | `fees_split.params.transaction_charge` |
| Flash's expected cut | `fees_split.integration` |
| the store's expected share | `fees_split.subaccount` |
| `bearer: 'account'` | `fees_split.params.bearer` — catches the silent flip above |
| the subaccount code | `subaccount.subaccount_code`, against **every** code this store has ever had (active or superseded), so a bank change mid-order is not read as a mismatch |

A mismatch flags the order and raises an instant `split_mismatch` alert carrying the order number,
the reason codes and an admin link — **no personal data**. If the split cannot even be recomputed
(a store or rate row changed underneath), that is recorded as `cannot_recompute:<code>` rather than
thrown, because a payment must never fail on a reporting step.

### 5.3 Refunds, returns, cancellations

- **Refunds** go to Paystack against the one transaction, exactly as today. Paystack decides the source: the store's share while Paystack still holds it, otherwise **Flash's balance**. **Chargebacks always hit Flash.**
- **What Flash is left out of pocket for is recorded, never auto-deducted** (founder decision 8, option (i)): one `store_refund_recoveries` row per event — order, store, amount, cause (`refund` / `partial_refund` / `return` / `chargeback`), the Paystack refund id, and a status of `owed` / `recovered` / `written_off`. Recovery happens by invoice under the agreement. The two rejected alternatives both reintroduce the §0 problem: netting it off a later order's split makes one customer's order pay for another's refund, and a transfer-recipient debit puts Flash back in the money path.
- **Returns:** the existing flat **R100 customer return fee** stands, and **stores pay nothing in Stage 0** (founder decision 9). Changing who bears returns needs the per-part refund work in Stage 1.8.
- **Cancellations:** the existing cancellation split policy is unchanged (10% store share, 5% driver share, recorded in `order_cancellation_store_shares`, still never paid — FI-110 is Stage 1). On a pre-pickup cancellation the store already keeps its 10%, so the recovery row records only the **rest** of its share — the two are never double-counted.

**As built (PR 7), and why it is shaped for an answer Flash does not have yet.** The founder's
decision is to **plan for the worst case**: assume every refund on a partner order comes out of
Flash's balance. The customer is refunded **in full and at once**, and the store's part is written
to `store_refund_recoveries` as `owed`, in the same transaction as the refund, with only
`order_id`, `store_id`, `amount`, `cause`, the status and the Paystack refund id. An admin later
marks it `recovered` or `written_off` — and if Paystack turns out to reverse the store's share
itself, that is the same admin action. Paystack's written answers on the exact pre-payout rule, the
refund cap and settlement timing were asked on 2026-12-27 and are due by **8 January**; the design
is arranged so those answers change **what an admin does with a row**, never a code path.

**What a part refund owes** (FI-412, founder, 2026-12-31 and 2027-01-01). Only the shop's share of the
**goods** that were refunded: goods less Flash's commission, at the rate stamped on the order, rounded
as it was at payment, and never more in all than the shop was paid. A refunded delivery fee and Flash's
own goodwill owe nothing. An admin making a part refund must fill in all three parts, 0 included; they
are saved at the front of the refund's `reason` (`admin_partial:goods=100.00,delivery=40.00,goodwill=0.00:…`,
built and read only by `services/refundParts.js`). What was typed always decides, even when it adds up
to everything left, so a full refund given as goodwill is never charged to the shop. A return owes the
share of the goods that came back: on a change of mind that includes the collection fee, because the
shop has its stock again. A part refund that says neither what it was for nor what the shop keeps is
never guessed: the customer is refunded and the "work it out by hand" alert goes out.

**THE BOOKKEEPING CAN NEVER UNDO THE REFUND** (founder review, 2026-12-28 --
FI-384). The recovery row is written in the refund's own transaction, which is
right, but the first version called it with a swallowed `.catch`. Postgres
aborts an entire transaction on any failed statement, and a `.catch` hides only
the JavaScript error, never the database's state -- so a failing INSERT turned
the COMMIT that followed into a **silent ROLLBACK**, losing the
`payment_refunds` row while the refund was still sent to Paystack: money out,
no record, the ceiling below blind to it, and a second refund possible. It now
runs inside a `SAVEPOINT`, which is the only construct that makes a failed
statement recoverable, and a failure raises an instant `recovery_record_failed`
alert **after** the commit. The same savepoint protects all four refund paths:
the automatic one, a pre-pickup cancellation, an **admin** refund (FI-386) and
a **stray** charge's refund (FI-387).

**AND THE SAME RULE FOR THE SPLIT RECOMPUTE** (founder review, round 3 --
FI-389). `describeSplit` calls `splitForOrder` on the **charge transaction's
own client**, so the same reasoning applies there: it too runs in a `SAVEPOINT`,
and a database failure is recorded as `cannot_recompute:db_error` so that **the
payment always commits**. A probe against the real database established that
the two shapes differ -- a swallowed abort followed immediately by `COMMIT`
returns the tag `ROLLBACK` and throws nothing (FI-384, a silent loss), whereas
one followed by another query throws `25P02` (FI-389, a loud failure and a
retry). Both are wrong; only the first loses money. **The standing rule for
this codebase: optional work on a transaction's client belongs in a savepoint,
because a `catch` hides the JavaScript error and never Postgres's aborted
state.** One instance of the pattern remains open in pre-existing code outside
Stage 0, recorded as **FI-390**.

**Flash enforces its own refund ceiling, because Paystack enforces none.** §7.2 measured a second
partial refund accepted on the same transaction, and R150.00 accepted against a R190.00 charge where
Flash's entire share was R92.51. So before any refund is recorded, the payment row is locked with
`SELECT … FOR UPDATE`, the refunds already in `processing` or `completed` are summed, and anything
that would exceed what the customer actually paid is refused. Two concurrent refunds are pinned by
an integration test: exactly one survives.

### 5.4 Does 10% cover the Paystack fee? — the worked example

**The fee is CONFIRMED** (founder, 2026-12-27, read off Paystack's own South African pricing page, which refuses automated fetches — HTTP 403 — so it had to be read by a person):

- **Local cards: 2.9% + R1.00 excluding VAT**, with the R1.00 **waived on transactions under R10**.
- **International cards: 3.1% + R1.00 excluding VAT.**

**Flash is not VAT-registered**, so the 15% VAT on those fees cannot be claimed back — it is a real cost, and the **inc-VAT figures are the authoritative ones throughout this document**. Effective local-card rate: **3.335% + R1.15**. (The ex-VAT column stays below only as the arithmetic's first step; every conclusion is drawn from the inc-VAT column.)

Flash's gross on a partner order = 10% of the item value + the whole delivery fee. The driver takes 75% of the fee (`max(R10, 25%)` stays with Flash), and the Paystack fee is charged on the **whole** amount the customer pays — the store's share included.

| Item value | Delivery | Customer pays | Store receives | Driver | Paystack fee ex VAT | Paystack fee **inc VAT** | **Flash net (inc VAT)** |
|---|---|---|---|---|---|---|---|
| R500 | R90 (near) | R590 | R450 | R67.50 | R18.11 | R20.83 | **R51.67** |
| R150 | R90 (near) | R240 | R135 | R67.50 | R7.96 | R9.15 | **R28.35** |
| R100 | R180 (far) | R280 | R90 | R135 | R9.12 | R10.49 | **R44.51** |
| R50 | R180 (far) | R230 | R45 | R135 | R7.67 | R8.82 | **R41.18** |
| R5,000 | R90 (near) | R5,090 | R4,500 | R67.50 | R148.61 | R170.90 | **R351.60** |

All figures are the inc-VAT ones an unregistered Flash actually bears. An international card costs 0.2 percentage points more (3.1% + R1 ex VAT, so 3.565% + R1.15 inc), which on the R590 charged in the R500 line costs a further R1.36 — it changes nothing about the conclusion.

**The answer: yes, with room, and Flash's net is never negative.**

Two things worth seeing, because they are not obvious:

1. **On small items the commission alone does not cover the gateway fee — Flash's 25% delivery-fee cut absorbs it.** Break-even, where 10% of the item value exactly equals the fee on the whole transaction (inc VAT): **item value ≈ R62 for a near delivery, ≈ R107 for a far one**. Below that the commission is in deficit on its own. It never matters in practice because Flash's cut of the fee is R22.50 (near) or R45 (far), against a gateway fee of about R4 (near) to R7 (far) on a delivery-only amount, so the floor on Flash's net per split order is about **R18 (near) / R38 (far)** even on a near-worthless item.
2. **Flash pays the gateway fee on the store's share too,** since the fee is charged on the full transaction. That is what makes the commission rate the real constraint: it must stay comfortably above the fee percentage (**3.335% inc VAT** on local cards) at any item value. **10% is comfortable. At 5% the commission alone would be in deficit on any item under about R250 (near) or R430 (far) — most of the catalogue — and a rate near the fee itself (3.335%) would leave Flash earning nothing on the store's goods at all.**

### 5.5 Gates, enforced in code

- **CORRECTED BY PR 8 (founder decision, 2026-12-28, option A).** The five gates decide **customer visibility**, not approval. The original wording above said a store "cannot be approved" until all five hold; building it that way would have **deadlocked every application** — see §5.6. What PR 8 actually built:
  - `approveStore` keeps its present meaning: *your application is accepted, come and set your shop up*. It gains no new gate, so the owner can log into the portal and do the four owner tasks.
  - **All five gates** — a location (`lat`/`lng`), an **active** subaccount, an acceptance of a **non-draft** agreement version, at least **3** active non-coming-soon products, and Flash's **test-order mark** — are enforced in `services/storeGates.js` and evaluated on **every customer read** (catalog, storefront, store page, Feed) and at checkout.
  - **Gate 5 is the go-live decision.** It is the admin's own `store_test_order_verified` mark in `admin_actions`, written only after a real split order has been verified against five named checks.
  - **A live store that loses a gate is hidden automatically**, with no admin action, and `store_gate_lost` says so once a day (the hourly `store-gate-watch` job). **Orders already placed are unaffected** — driver, tracking, completion, cancellation and refunds all carry on; only NEW orders and visibility change. Proven in `tests/integration/storeGates.test.js`.
  - **Flash Closet (`is_flash_owned`) is exempt** from all five, and is reported as *exempt* rather than as *passing*.
  - **No migration, no new column, no new switch key, no env var.** The agreement version lives in `src/services/storeAgreement.js` (two lines to publish the real text) and the test-order mark and test window live in `admin_actions.metadata` (jsonb).
- **`partner_stores`** — a global feature switch, **default OFF and fail-closed**, so no row, a cold start or a failed check all mean off. It is **not a route guard**: a 503 would break the whole catalog. It filters partner-store products out of the customer catalog and storefront, the same way a suspended store's products already drop out. Same pattern as `feed` and `driver_free_month` (`docs/KILL_SWITCHES.md` §"For developers").
- **A new switch key needs a migration** — `feature_switches.key` carries a CHECK of the allowed keys. v54 widens it and seeds `partner_stores = false`.

### 5.6 The two deadlocks PR 8 had to resolve

Both were found while planning PR 8; the second was the founder's catch.

**1. The owner cannot act before approval.** `authenticateStore` (`middleware/auth.js`) refuses any store whose `status` is not `approved`, and `storeOnboardingController` leaves the owner's account inactive with no password until `StoreOnboardingService.approve` mints the invite token. Four of the five gates are owner actions. So gating **approval** on them would have meant: the owner cannot log in until approved, and cannot be approved until they have logged in and done four things. Resolved by separating *application accepted* (unchanged) from *visible to customers* (all five gates), as §5.5 now describes.

**2. Gate 5 can never be satisfied.** Gate 5 is a real test order proving the split reaches the store's bank — but a store is invisible and unorderable until **all five** gates hold, gate 5 included. So the test order could never be placed. Resolved with a **test window**: an admin opens a named, 60-minute window for **one store and one customer account**, recorded in `admin_actions.metadata`. While it is open that one account — and nobody else, signed in or not — can see and order from a store that passes gates 1–4. The order is a **real order** through the normal app, the normal checkout and PR 7's real split; `orders` carries no test flag (that would have been a migration) and the audit trail is the two `admin_actions` rows plus the `store_test_window_opened` and `store_test_order_placed` alerts. Rules, all founder conditions of 2026-12-28:

- **One open window per store. A second is refused, not swapped** — swapping would hand visibility to a different account mid-test and leave two "opened" rows whose order decides who could see what.
- **Expiry is judged in SQL against `now()`.** The cached "is any window open anywhere" boolean (15 s) may only ever **short-circuit** the clause away; it can never grant visibility, and it fails to `false`.
- **The response cannot poison the shared cache.** `/api/inventory` and `/api/stores` are public and `cache(60)`; `middleware/cache.js` now keys on `req.userId || req.testWindowUserId`, so the test account's answer is stored under its own key and the public key never holds a not-yet-live store. Proven in `tests/unit/storeTestWindowCache.test.js`.
- **"Test order verified" verifies.** It refuses unless all five of: the order's store is this store, its user is the window's user, it was created inside the window, it is paid, and its payment shows `split_mismatch = false` with observed subaccount cents equal to the expected store share. The checks, the order id, the payment id and the cents are stored in the mark's metadata. The founder confirms the bank receipt by hand.
- **No window can open on production until the real agreement is published (FI-326)**, because a draft satisfies no gate. That is intended, not a side effect.

---

## 6. Retiring the wrong design — exactly how

The "Payout Details" page is already unreachable: `roleNav.js` lists it for no role and `App.jsx` has no `/banking` route. Stage 0 makes that permanent.

| Thing | What happens to it |
|---|---|
| `storeBankingRoutes.js`, `storeBankingController.js` | **Removed in PR 6**, together with `tests/unit/storeBankingController.test.js` and the `/api/store-banking` mount in `src/server.js`. The endpoints no longer exist (404). No `storeBanking` reference remains anywhere in `src/` or `tests/`. |
| `StoreTransferRecipient.js`, the `store_transfer_recipients` table, **and every row** | **Kept, never deleted.** "Which account did this store's money go to" must stay answerable. |
| `roleNav.js`'s "restore once a live key exists" comment | **Replaced in PR 6** with a tombstone *and a correction*: both halves of the old claim were false (the key is live; the bank list was empty because of Flash's own underscore bug). Never restore this for paying a store; see `store_subaccounts`. |
| `settlement_config`, `store_settlements`, `store_settlement_line_items` | **Left exactly as they are** (unused orphans, FI-065). Marked in `SCHEMA_BASELINE.md` as retired and **never to be used to pay a store**. |
| `paystackService.createTransferRecipient`, `initiateTransfer` | **Kept.** Drivers use them (`payoutService`), and Paystack has confirmed `basa` driver transfers are allowed for a registered business. |

---

## 7. What must be proven in Paystack **test mode** before PRs 6 and 7

Run locally against the real test API with a `sk_test_` key in **`backend/.env.test`** (git-ignored by `backend/.gitignore:14`; the key is pasted in by the founder and is never printed, logged or committed). `paystackService.request` only throws on a test key when `NODE_ENV=production`, so a local run reaches the real test API. `tests/setup/assertLocalTestEnv.js` refuses any `sk_live_`/`pk_live_` key outright.

| # | To prove | How, and why it matters |
|---|---|---|
| 1 | **Subaccount creation works in ZA** | `POST /subaccount` with `business_name`, `settlement_bank`, `account_number`, `percentage_charge`. Record the response and whether it comes back unverified. |
| 2 | **Which split shape routes a flat rand cut** — the one thing genuinely unpredictable | Intended: `subaccount` + `transaction_charge` + `bearer` on `/transaction/initialize`, with `transaction_charge` = Flash's cut. **The direction of `transaction_charge` is unverified** — whether it is what the main account keeps or what the subaccount is charged. Proof is one R100 test charge where the dashboard shows Flash keeping exactly its cut. Fallback: the `/split` API with `type: 'flat'`, which also carries us to Stage 1.7's multi-split. |
| 3 | **`bearer` puts the fee on Flash, not the store** | Founder decision 2 in API terms. Read the dashboard, not the docs. |
| 4 | **`GET /bank?country=south_africa`** | The "Get paid" dropdown depends on it. Test mode first; then the live key, since the whole page is a dead end without it. |
| 5 | **Refunds on a split** | A full and a partial refund, on a settled and an unsettled split, reading the dashboard for whether the store's share or Flash's balance was debited. Paystack's email of 2026-12-10 says both happen depending on settlement; the plan wants to see it. |
| 6 | **Settlement timing** | What the dashboard actually reports for a ZA subaccount. **The portal says "usually the next working day" only if that is what is observed** (founder decision 7). |
| 7 | **Limits** | Subaccounts per account, recipients per split. Paystack did not answer; record whatever the API enforces. |

Every call made and every response shape is recorded in the PR that uses it, including anything that contradicts Paystack's emails of 30 November and 10 December 2026.

---

### 7.1 What test mode actually returned (2026-12-27, before PR 6 was written)

Run against the **real Paystack test API** with the founder's `sk_test_` key in
`backend/.env.test`, never printed, logged or committed. Items 1, 2, 3, 4 and 7
are **proven**; items 5 and 6 remain PR 7's gate. The founder checked these
numbers independently and confirmed them the same day.

| # | Result |
|---|---|
| 1 | **Proven.** `POST /subaccount` needs exactly four fields: `business_name`, `bank_code` (`settlement_bank` is accepted as a synonym), `account_number`, `percentage_charge`. Currency is derived from the bank. The response **echoes the full account number**, returns `settlement_bank` as the bank's **name**, a `subaccount_code` (`ACCT_…`), `is_verified: false`, `settlement_schedule: "AUTO"`, `active: true`, `domain: "test"`, and `account_name: null` — ZA subaccounts are **never** name-verified. Deactivation works: `PUT /subaccount/:code {active:false}` → 200, and the change persists on re-fetch. Paystack does **not** dedupe bank accounts: the same account number created a second subaccount, so one-per-store is v54's indexes, not Paystack's. |
| 2 | **Proven, and the docs are wrong.** `percentage_charge` is what the **main account KEEPS** (docs-v2 says the opposite): R100.00 with `percentage_charge: 10` → store **R90.00**, Flash **R5.51**, Paystack **R4.49**. And **`transaction_charge` completely overrides `percentage_charge`** — on Flash's real shape, R190.00 (R100 items + R90 delivery) with `transaction_charge: 10000` → Paystack R7.49, Flash **R92.51**, store **exactly R90.00**. So PR 7's flat cut works, and the `/split` fallback is not needed. |
| 3 | **Proven.** `bearer: 'account'` puts the Paystack fee on Flash (it is also the default when omitted); `bearer: 'subaccount'` moves it to the store (store R70.51, Flash the full R25.00). Founder decision 2 holds as written. The fee is **inc-VAT**: 2.9% + R1 × 1.15 — R4.49 on R100.00, R7.49 on R190.00. |
| 4 | **Proven — and it was a bug in Flash's code.** `country=south_africa` (underscore) answers **HTTP 200 with zero banks**; `country=south africa` and `currency=ZAR` each return **33 ZA banks** with 6-digit BASA codes. That underscore is why the store page was shelved and why the driver bank dropdown has always been empty. Fixed in PR 6. **No live call was made**; the live key was never read. |
| 5 | **Run, and the answer is that Paystack does not disclose it** (2026-12-27). A full refund and two partial refunds on real split charges were all accepted and queued: `status: pending`, `deducted_amount` = the refund amount, `fully_deducted: 1`, `settlement: null`, `expected_at` about 16 days out, and the transaction moves to `reversal-pending`. **Nothing in the refund object, or anywhere else in the API, says which party the money comes back from** -- there is no per-party breakdown, and `fees_breakdown` and `connect` are both null. Two further findings, neither expected: a **second** partial refund on the same transaction was accepted, and a refund of **R150.00 on a R190.00 charge -- more than Flash's entire R92.51 share** -- was accepted with no warning. So PR 7 assumes the worst case (every refund comes out of Flash's balance, founder decision 2026-12-27) and enforces its **own** refund ceiling, because Paystack enforces none. |
| 6 | **Cannot be shown in test mode, plainly.** `GET /settlement` returns **0 rows** (`total: 0`) -- test-mode money never settles -- and every refund above stayed `pending` with `settlement: null`. There is no test-mode evidence for the after-settlement case at all, so none is claimed. Paystack's support thread of 1 December 2026 remains the only statement (chargebacks always from Flash's balance; after payout a refund debits Flash's balance; before payout the subaccount's share "may be reversed or recovered"; original fees non-refundable), and the exact pre-payout rule, the refund cap and settlement timing were **asked in writing on 2026-12-27, answers due by 8 January**. PR 7 is deliberately designed so those answers change only **what an admin does with a recovery row**, never a code path. The portal still says **nothing** about when money arrives (founder decision 7). |
| 7 | **Proven as far as the API enforces it.** `percentage_charge` accepts 0 and 100, refuses 101, allows decimals (10.5), refuses non-numeric; a bad bank code → "Settlement Bank is invalid"; `account_number: "1"` → `invalid_account_number`. `settlement_schedule` is per-subaccount, defaults to `AUTO`, accepts `auto`/`weekly`/`monthly`/`manual` (stored upper-case) and refuses `daily`. No subaccount-count limit was hit. **ZA account-name resolution does not exist:** `GET /bank/resolve` → *"Please supply one of the following valid currencies: NGN, USD, GHS, KES"*, and `POST /bank/validate` accepts the ZA shape but answers *"You have insufficient balance to perform account validation"* — it is the paid call the founder declined. |

**What PR 6 sets, and why.** `percentage_charge: 10` at creation. PR 6 charges
nothing; the number only matters if PR 7 ever omits `transaction_charge`. In
that case 10% of the **whole** total over-pays the store (R190.00 → store
R171.00, Flash R11.51): Flash under-collects its commission and loses the
delivery fee, but **the store is never short-paid and no customer is
overcharged**. Every other value fails worse. PR 7 must still compute
`transaction_charge` = 10% of items + the whole delivery fee and **refuse to
charge rather than fall back** (FI-379).

### 7.2 What test mode returned for PR 7 (2026-12-27, before the split was written)

Seven more real test charges and four refunds, same key, same rules. The
founder checked these numbers independently and confirmed them.

| Question | Measured answer |
|---|---|
| Does a **saved card** split the same way? | **Identically.** `charge_authorization` with `subaccount` + `transaction_charge: 10000` + `bearer: 'account'` returned `fees_split {paystack: 749, integration: 9251, subaccount: 9000}` -- the same as a fresh card charge. |
| Is the split **sticky** to the authorization? | **No.** The same authorization charged again with the fields omitted returned `fees_split: null` and no subaccount: **Flash would keep the store's share.** Every charge and every retry must carry them. |
| What if Flash's cut is **below the Paystack fee**? | **Paystack silently overrides `bearer` to `'subaccount'` and the store pays the whole fee.** Cut R7.48 against a R7.49 fee -> bearer came back `subaccount`, store short by the full R7.49. Cut R7.49 -> bearer `account`, store exact. **One cent decides it.** |
| `transaction_charge: 0`? | Accepted, and the same flip: store R182.51, Flash R0.00, **the store paid the fee**. |
| `transaction_charge == amount`? | Accepted silently; the **store gets R0.00**. |
| `transaction_charge > amount`? | Refused: HTTP 400 *"Invalid split transaction values"*. |
| An unknown or **deactivated** subaccount? | Refused: 400 *"Invalid Subaccount"* / **404** *"Invalid Subaccount."* -- never charged without a split, so PR 6's deactivate-on-bank-change cannot divert a store's money to Flash. |
| What can be **checked after payment**? | `fees_split.paystack/integration/subaccount` as **numbers**, `fees_split.params.bearer/transaction_charge/percentage_charge` as **strings** (Paystack's own echo of what we sent), plus `subaccount.subaccount_code`, `status` and `requested_amount`. |
| The `charge.success` **webhook body**? | **Not verified** -- receiving a test webhook needs a public tunnel and a Paystack dashboard change. Not needed: `verify` is server-side and already on the payment path, and both the webhook and the reconciliation job go through the same check. |

**The fee floor uses the INTERNATIONAL rate** (founder decision, 2026-12-27).
Local cards are 2.9% + R1 and international cards are 3.1% + R1, both plus 15%
VAT, and Flash cannot know which card will pay until after the charge. A cut
that clears the local fee but not the international one would flip the fee onto
the store the moment a foreign card paid -- for that order only. So the guard is
`ceil((3.1% x total + R1) x 1.15)`, and a unit test pins a basket that passes at
2.9% and is refused at 3.1%.

**PRIVACY, found while proving this.** The verify payload -- and therefore the
`charge.success` webhook body -- carries `subaccount.account_number`: the
store's **full bank account number**, plus its `business_name` and
`settlement_bank`. The refund object carries the **Paystack dashboard user's
email address** in `merchant_note` and `refunded_by`, **and the customer's own
name, email address and phone number** in a full `customer` object (measured
2026-12-28, after this was first written). Neither payload may be logged,
stored, sent to Sentry or put in an alert; PR 7 lifts out only the code and the
cents, and proves it with a test. (The one pre-existing exception was recorded
rather than hidden: `payment_refunds.provider_response` stored the whole refund
response -- FI-382. **That is now fixed**, in its own PR straight after PR 7:
`src/utils/providerResponse.js` whitelists both the refund and the transfer
payloads at every write site. Existing rows are untouched by the code change;
the cleanup SQL for them is `PROD_MIGRATIONS.md` section 10.1.)

**16 test-domain probe subaccounts** exist from this work. The founder's
instruction is to leave them alone.

---

## 8. The PRs

Each is independently reviewable, shippable and testable. `partner_stores` stays **off** throughout, so nothing reaches a customer until the founder switches it on. The founder reviews and merges each before the next starts.

| # | PR | Stage item | Needs |
|---|---|---|---|
| 1 | **This one.** Design record, agreement placeholder, website copy, FI updates, the stale `sk_test` correction | — | nothing |
| 2 | **Built.** Pickup from the store's own location; **any** store with no location is refused (see the correction in §3) | 0.1 / FI-094 | backend deploy |
| 3 | **Built.** Migration v54, file only: `stores.is_flash_owned`, `store_subaccounts`, `store_agreement_acceptances`, `store_refund_recoveries`, the `partner_stores` switch seeded off. No code reads it (FI-372) | — | **A–E** |
| 4 | **Built.** Partner stores card-only, both paths; `partner_stores` filtering of the catalog, storefront, checkout **and the Feed** (the founder's review found the fourth). Closes FI-312 and FI-372 | 0.2 / FI-312 | backend deploy |
| 5 | **Built.** The shop: the location pin (the browser's own position, no map library — FI-373), logo, cover photo, description and address, Owner-only, with a live preview. Flash's own shop's pin is locked server-side. Closes FI-321 | 0.4 / FI-321 | backend + portal |
| 6 | **Built.** Subaccount registration + "Get paid", Owner-only and behind `partner_stores` as a **route guard** (the one exception in `KILL_SWITCHES.md`); retires the recipient page (§6); fixes `getBankList` and gates the two driver bank routes on `driver_payouts`. Records FI-375…FI-380 | 0.5a | backend + portal |
| 7 | **Built, then hardened by the founder's review** (FI-384..FI-389). The split at payment time (`transaction_charge` + `bearer: 'account'` on every card path), the commission frozen at payment, the after-payment check, Flash's own refund ceiling, and the recovery record. Closes FI-378 and FI-379; records FI-381, FI-382, FI-383 | 0.5b / FI-093 | backend deploy. **Still gated on FI-326** before the switch goes on |
| 8 | **Built.** Agreement acceptance (owner-only, versioned, 30-day grace, a draft never counts) + the five gates as **customer visibility**, the test window that makes gate 5 reachable, the hourly `store-gate-watch` job and three new alerts. Resolves both deadlocks (§5.6). Records FI-393, FI-394, FI-395 | 0.5c | backend + portal |
| 9 | The admin review screen; reasons saved and emailed; FI-316 | 0.8 / FI-315 | backend deploy |
| 10 | Portal sign-up alert + digest count; category dropdown; sign-up wording | 0.8 / FI-354, FI-320 | backend + portal |
| 11 | The 6-step checklist and the store's live status | journey 3–4 | backend + portal |
| 12 | Store name and logo on products; the shop page; "Verified shop" | 0.6 / FI-314 | backend, then **customer OTA 1.1.0** |
| 13 | The money on every order; returns and refunds in plain words | journey 6 | backend + portal |
| 14 | The weekly store email and one support contact | journey 7 | backend deploy |

**Why the checklist (PR 11) comes after the screens it links.** Building it in PRs 5, 6 and 8 would mean writing it three times. The switch is off throughout, so no real store ever sees a half-built checklist.

**Why PRs 6 and 7 are separate.** Registering a subaccount and routing a payment through it are different risks. Registration is proven, reviewed and merged before anything about payment routing moves.

---

## 9. Founder decisions (2026-12-27)

| # | Decision |
|---|---|
| 1 | **Commission: 10%** — the existing active global row. Changing it later stays an INSERT, not a deploy. |
| 2 | **Flash bears the Paystack fee** out of its cut; the store sees a clean "you receive". Worked example: §5.4. |
| 3 | **Minimum products before submitting: 3.** |
| 4 | **No `/bank/validate` in Stage 0.** Revisit after Paystack's POPIA answer, due 8 January 2027. |
| 5 | **First test order: a manual checklist item only**, not built. |
| 6 | **Opening hours: later.** Recorded as **FI-369**. |
| 7 | **Settlement: Paystack's ZA default**, confirmed in test mode before PR 6 ships. The portal says "usually the next working day" **only if that is what is observed**. |
| 8 | **Refund/chargeback recovery: option (i)** — `store_refund_recoveries`, **record only, never auto-deduct**. |
| 9 | **Returns: the R100 customer fee stands; stores pay nothing in Stage 0.** |
| 10 | **Store ratings: deferred.** The shop page shows "Verified shop" only. Recorded as **FI-370**. |

---

## 10. What I could not verify

- ~~**Paystack's real South African card fee and VAT treatment.**~~ **Resolved 2026-12-27:** the founder read Paystack's own ZA pricing page (it returns HTTP 403 to automated fetches, so this could only be done by a person) — 2.9% + R1 ex VAT local, R1 waived under R10, 3.1% + R1 international. Flash is not VAT-registered, so §5.4 now treats the inc-VAT figures as authoritative.
- **Everything in Paystack's emails** of 30 November and 10 December 2026: split support, multi-split, the refund and chargeback rules, `basa` driver transfers, subaccount verification, the R3 account check. No Paystack API call has been made and nobody has been contacted.
- **Paystack's subaccount and split limits**, and `GET /bank?country=south_africa` on the live key — §7 items 4 and 7.
- **POPIA: ID-number retention and consent**, and **Apple Pay** — Paystack has answered neither.
- **Real-phone and real-portal behaviour** of anything in §4. Every PR carries its own device checklist for exactly that reason.
