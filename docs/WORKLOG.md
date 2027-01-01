# Flash — Work Log

Newest first. One entry per merged or open piece of work: date, branch/PR, what changed, how it was verified, and anything left open. Code history is in git; this log records the **why** and the **evidence**.

---

## 2027-01-01 — What a shop owes after a part refund (`fix/fi412-part-refund-owed`)

**Closes FI-412 and FI-414. Records FI-415, FI-416 and FI-417. No migration, no dependency, no env var, no app or portal change, `partner_stores` stays false, nothing on production.**

### What changed

- **The admin Refund page asks what a part refund is for.** The admin chooses full or part. A part refund has three required boxes: goods, delivery, and Flash goodwill. The server checks all of it again.
- **A shop now owes only its share of the goods part**, at the commission rate stamped on the order. Delivery and goodwill owe nothing.
- **Returns say what they are made of** from their own saved figures, and are now recorded with the cause `return`.
- **A retried cancellation refund remembers the 10% the shop keeps** (FI-414).

| Goods R348, delivery R40, 10% commission: the shop was paid R313.20 | Recorded before | Recorded now |
|---|---|---|
| R40 delivery | R40.00 | nothing |
| R100 goods | R100.00 | R90.00 |
| R50 goodwill | R50.00 | nothing |
| R100 goods + R40 delivery | R140.00 | R90.00 |
| Full refund | R313.20 | R313.20 |
| Change of mind, all goods back (R60 collection fee) | R288.00 | R313.20 |
| Wrong item: R100 goods + R40 delivery | R140.00 | R90.00 |
| Cancelled after the shop prepared it, refund sent once | R278.40 | R278.40 |
| The same, after one failed try | R313.20 | R278.40 |

### Decisions worth remembering

- **What was typed always decides.** A goodwill refund of everything left is stored as a full refund, so the order is closed as before, but the shop owes nothing. The plan had missed this case; it would have charged the shop in full.
- **A later full refund still tops up to the whole share**, goodwill before it or not: full refunds work as they did.
- **The parts have limits too:** no more for goods, or delivery, than was paid for it. When that can't be known (an earlier cancellation, or a refund from before this change), only the total is checked, so an honest refund is never blocked.
- **A page left open from before the deploy is refused**, with a message to reload. Its bare amount would otherwise have become a full refund.
- **One file more than the plan listed:** `services/refundParts.js`, so that the saved text is built and read in one place.

### Evidence

- **Before this code:** backend 3459 of 3488, portal 293 of 293. The 29 backend failures have one cause, this computer being slow to start: `unpaidStockHold` (28 tests) ran out of its 30-second setup time and left its test shop behind, and one test in `partnerStoresMigration` then counted that shop. Both files passed when run again.
- **With it:** backend **3576 of 3576**, portal **293 of 293**. That is 88 new backend tests.
- **Every "recorded now" amount is checked against a real local Postgres**, in `tests/integration/partRefundOwed.test.js`. The "before" amounts come from running the old rule on the same order. The order is paid through the same code that handles a real Paystack payment; Paystack itself is a mock.
- **Mutation checks:** 28 of 28 caught, each file restored byte for byte. The first round caught 27. The one that got through showed that a return made under the old returns flow was not tested on a partner order, so that test was added.
- **The Refund page was filled in for real**, in headless Edge against the real admin panel, the local database and a fake Paystack: a missing part, a double click, three refused refunds, a full refund of the rest, everything back as goodwill, and Flash's own shop. 21 of 21 checks passed.
- **Not tested:** a real Paystack refund with the longer merchant note.

## 2027-01-01 — Stage 0 PR 14: the Monday shop email, a way to reach Flash, and the launch announcement (`feat/store-weekly-email`)

**Closes FI-404. Records FI-413. Records the founder's decisions on FI-411 and FI-412. No migration, no dependency, no env var, no customer- or driver-app change, `partner_stores` stays false, nothing on production.**

### What this adds

- **Monday shop email.** At 08:00 SAST every Monday, each approved partner shop gets last week's orders, item sales, Flash's commission, its share and anything owed. It goes to active owners, store managers and finance staff. The figures come from `storeOrderMoney.js`, so they are the ones on the shop's own Analytics page. Nothing is sent while `partner_stores` is off, so on production today the job does nothing.
- **How to reach Flash.** Every portal page, before and after sign-in, says "Need help?" with the support address, and so do the store emails. The address is one constant, `config/support.js`. `authController` and `messageController` only swap the address they already had for that constant.
- **The launch announcement (FI-404).** A box on the admin Store Review page, preview first, owners only. Three versions: live, steps left, and only Flash's test order left.

### Decisions worth remembering

- **No new table.** "Already sent" is a row in `daily_job_runs` (v53), claimed per shop before the email goes out. A restart, a deploy with two instances running, or a double click cannot send a second copy.
- **Alerts come first.** The Monday email stops while 20 of the day's 60 emails are still free. Skipped shops are named by id in the log, counted in the evening digest, and go first the next Monday.
- **A failed weekly email shows only in the log**, not in the digest, which reports skipped shops only (as approved).
- **A percentage is printed only when it is true.** If the week's orders used two commission rates, the email shows the rand amount alone. `commissionRate` is a new field in the Analytics answer; nothing was removed.
- **No payout timing and no promise about how owed money is settled**, the same rule as PR 13.
- **The audit record is written before the first email.** If it cannot be written, nothing is sent.

### Evidence

- **Before this code:** backend 3397 of 3398 (`healthRoutes`, 15 of 15 alone), portal 276 of 276.
- **With it:** backend 3483 of 3488, portal 291 of 293. That is 90 new backend tests and 17 new portal tests.
- **The five backend failures** are all in `storeTestWindow` and come from one check, "was this order placed after its window opened". The cause is this computer: measured over 60 seconds, the local test database's clock jumped **backwards by about 7.7 seconds, 9 times**. The file passes 21 of 21 alone, three times running. PR 14 does not touch that code.
- **The two portal failures** are 20-second timeouts in `SignupPage.test.jsx`, on a run that took 604 s instead of 263 s. The page is not slower because of this change: back to back, main took 47 s and 27 s, this branch 26 s and 19 s, and every test passed.
- **Mutation checks:** 27 of 27 caught, each file restored byte for byte.
- **The admin page was clicked through for real**, in headless Edge against the real panel, the local database and captured emails: switch off, preview, send, one shop failing, sending again. That found a message that could hide a missed shop when two sends overlap. Fixed, with a test that failed first.

## 2026-12-29 — Stage 0 PR 13: the money on each order, in the store portal (`feat/store-order-money`)

**Closes FI-407 and FI-409. Records FI-408 and FI-410. No migration, no dependency, no env var, no customer- or driver-app change, `partner_stores` stays false, nothing on production.**

### What this adds

A shop can now open one of its own orders and see what the money on it did: the item value, Flash's commission with the rate that was applied, the shop's own share, and one line saying the card payment was split by Paystack. It can also see this week's and this month's totals on Analytics, including anything recorded as owed back to Flash after a refund.

**Every figure is the server's.** The portal computes no money rule of its own: `storeOrderMoney.js` decides what an order's money means and hands the screen a `state`, and the screen renders the state it is given. A copy of "items minus commission" in React could not be tested against the split that actually ran and would disagree with reality on exactly the orders that matter — a mismatched split, a partial refund.

### The five states, and the exact wording

| State | What the shop sees |
|---|---|
| `paid` | The breakdown, then *"Paid by card, split by Paystack."* and *"Paystack pays your share into your bank account."* |
| `checking` | *"Flash is checking this payment"* — *"Paystack's record of this payment doesn't match what we expected, so we're not showing you a share we can't stand behind yet. Nothing is wrong with your order — we'll sort this out and this page will update."* **No figures at all.** |
| `unpaid` | *"Not paid yet. The breakdown appears once the customer's card payment goes through."* |
| `no_split` | *"Flash's own stock — there's no store split on this order."* |
| `unavailable` | *"We couldn't load the money on this order. Your order itself is fine."* |

Refunds, per the founder's wording decision: **"That's your share of a refunded order. Flash will contact you about settling it."** — and nothing else. The recovery method is still an open agreement decision, so the screen promises neither an invoice nor an automatic deduction. Settled and written-off rows say *"Already settled. Nothing to pay."* and *"Written off by Flash. Nothing to pay."*

**No payout timing, anywhere, in any state.** Paystack's settlement timing for a subaccount has never been confirmed in writing, so one sentence is the whole promise. A unit test scans every constant for timing words, so a helpful "within 2 business days" added later fails without anyone having to remember the rule.

### Why `checking` shows nothing

`orderChargeService` writes `split_mismatch` straight from `storeSplitService.checkAppliedSplit`, which already flags an observed subaccount figure that differs from the expected one. That one flag is the whole definition of "in doubt" — this service reads it and does not re-derive the comparison, which would be a second definition free to drift from the one the admin panel and the mismatch alert both read. Where Flash does not yet know what happened, a shop owner is shown nothing rather than a number they could not tell apart from a settled one.

### Two bugs found on the way

- **FI-409 (High):** `GET /api/store-orders/:orderId` returned `o.*` — all 60 columns — handing a partner shop the customer's delivery address and coordinates, both phone numbers, and Flash's own `driver_payout` and `cancellation_penalty`. Now an explicit 17-column store-safe list with `u.name`/`d.name` only and **no phone numbers at all**. The order **list** endpoint was already an explicit 10-column select — checked, not assumed.
- **FI-407 (Medium):** a return's reverse-delivery order counted as a paid sale on the shop's Analytics tile. Both counting queries now use the one definition, `PAID_SALE_SQL`. Returns stay visible in the Orders list; they leave the counts and the sums only.

### One order is one shop's items — confirmed, not assumed

The money block would be wrong on a mixed basket, so this was checked before it was built. `Order.create` throws *"Your basket contains items from more than one store"* when the basket spans stores, and `store_id` is **derived** from the basket, never accepted from the caller. Only two `INSERT INTO orders` statements exist; the other copies the parent order's single `store_id`.

### One place that decides which SAST day a timestamp is in

`orders.created_at` and `payments.created_at` are `timestamp` **without** time zone holding UTC digits; `store_refund_recoveries.created_at` is `timestamptz`. Using the wrong day expression moves everything after 22:00 SAST into the neighbouring day, week or month. Both expressions were already written out twice in `DigestStats`; they are now `utils/sastWindow.js`, which `DigestStats` and the new summary both read. The `DigestStats` SQL was proven byte-identical before and after, and its tests pass unchanged (45 of 45).

### Files

| File | Why |
|---|---|
| `backend/src/utils/sastWindow.js` | **New.** The one definition of the SAST day boundary, plus `weekStart`/`monthStart` (Monday, matching the Monday shop email). |
| `backend/src/models/DigestStats.js` | Its two local day expressions replaced by the shared ones. Byte-identical SQL. |
| `backend/src/services/storeOrderMoney.js` | **New.** The one definition of what a shop is told about its order money: five states, the refund wording, and the summary SQL. |
| `backend/src/controllers/storeOrderController.js` | FI-409's column list; the money block for owner/store manager only; the week/month summaries; FI-407 on both counting queries. |
| `backend/src/services/storeSplitService.js` | **Comment only** — its claim that no store endpoint reads a payments row is no longer true, and now names the first reader. |
| `flash-store-portal/src/pages/OrderDetailPage.jsx` | **New.** One order, with the money on it. Every sentence an exported constant. |
| `flash-store-portal/src/pages/OrdersPage.jsx` | The order number links to it. |
| `flash-store-portal/src/pages/AnalyticsPage.jsx` | "This week and this month". |
| `flash-store-portal/src/App.jsx` | The `/orders/:orderId` route. |
| `flash-store-portal/src/pages/OrdersAlert.test.jsx`, `OrdersPolling.test.jsx` | A `MemoryRouter` wrapper, because the list now holds a `Link`. Nothing else about them changed. |
| Tests | `tests/unit/storeOrderMoney.test.js` (new), `tests/unit/storeOrderController.test.js` (appended), `tests/integration/storeOrderMoney.test.js` (new), `OrderDetailPage.test.jsx` (new), `AnalyticsPeriods.test.jsx` (new). |

### Verification

Real numbers are in the PR body. Nine mutation checks were run, every one caught — including one that **found a real flaw**: a `pick()` allow-list described in this service's own header as "the privacy boundary" turned out to be decorative (adding `subaccount_code` to it changed no response and failed no test, because nothing ever spread the picked object). It was removed rather than wired up, and the header now says plainly that the field-by-field construction is the boundary. A guard that looks protective and is not is worse than no second guard: the next person adds `...split` believing the list covers them.

### Review round 1 (the founder's review of #189, 2026-12-29) — three real bugs

All three were states or sums that **said one thing and did another**, which is the class this PR exists to prevent, so all three were fixed in the PR rather than recorded.

1. **The share included the orders it said it excluded.** The screen said a checked order "is not in the commission or share totals" while `SUM(o.store_commission)` and `item sales − commission` included it. Both sums are now filtered **the same way** (`CHECKING_SQL`), and `settled_item_sales` is its own column, because filtering the commission alone would have left the checked order's full item value in the share and overstated it *further than doing nothing*. With something being checked, `item sales − commission` deliberately no longer equals the share, and the note now reads "…for the orders that are settled."
2. **A refunded order told its shop the card payment had not gone through yet.** `refunded`, `refund_failed` and `refund_pending` all fell through to `unpaid` — printed directly above the refund block saying the opposite. `refunded` now says *"This order was refunded to the customer."*; the other two are their own state (`refund_open`), headed *"Flash is checking this payment"* with the founder's sentence *"There's a refund on this order that isn't finished yet. You don't need to do anything. This page will update."* They never show the split-mismatch explanation, which would be untrue of a refund, nor the word "failed", which would read as a problem with the shop's own money.
3. **A return order did too**, for the same reason: a return is `paid` with no card payment row. It now says *"This is a return, not a sale. There's no money for your shop on this order."*

**Can a paid partner order have `store_commission` NULL? Yes** — `orderChargeService.describeSplit` returns `commissionRand: null` when the split cannot be recomputed at webhook time (subaccount deactivated, rate withdrawn) and the order is still marked paid. Such an order is now counted as being checked. The clause is scoped to partner stores (`s.is_flash_owned IS NOT TRUE`) because **Flash's own shop stamps commission at completion, not at payment** — without the scope, Flash Closet's ordinary in-flight orders would all have been reported as "being checked", which would be false.

**Partial refunds, answered rather than assumed:** a partial admin refund leaves `payment_status` at `'paid'`, so the screen shows the original share. Recorded as **FI-411** with a test that documents it, not fixed — netting a partial refund off the share is a share-definition decision, not a bug fix.

Eight mutation checks on this round, all caught, every file restored byte-identical: the old share arithmetic (5 fail), filtering the commission only (5), dropping the NULL-commission guard (5), inverting the Flash-owned scope (3), ignoring the refund statuses (6), dropping the return branch (3), refunded falling back to "unpaid" on the page (2), and an unqualified share note (1).

Two more for the unfinished-refund wording: the page printing the mismatch sentence (1 fails) and the server mapping both statuses back to `checking` (4 fail).

**Local suites for this round.** Portal: 21 files / 276 tests, all passed. Backend: **no fully clean local run.** The last one was 3392 of 3397, made before the unfinished-refund wording, on a machine short of memory. Four failures were database connection timeouts (`orderRoomEviction`); the fifth was an assertion in `trustedWindowStart` (auto-match found no driver), cause not proven. Every suite that failed in the last two runs passes on its own (188 of 188 together with the order-money suites). CI on the pushed commit is the deciding run.

### Open

- **FI-408** (the same return miscount in the digest and admin stats), **FI-410** (the Orders list's `o.total` sitting beside the new money block) and **FI-411** (a partial refund's stale share) are recorded, not fixed, on the founder's instruction.
- PR 14 adds the weekly Monday shop email, the support contact, and FI-404's announcement.

## 2026-12-29 — FI-401: the owner's email address out of the logs (`fix/fi401-owner-email-in-logs`)

**Closes FI-401. Three lines of production code. No migration, no dependency, no env var, no app or portal change, nothing on production.**

### What was wrong

`storeOnboardingService.approve()` logged `owner=${owner.email}` when the welcome email failed. It is a real path, not a theoretical one — it showed up in the test output of a full backend run — and against the founder's standing rule that no log line may carry an email, a phone number or an address.

### It was two leaks, not one

Dropping the interpolation fixes the half that is visible. The other half is `err.message`: **Resend quotes the address it rejected in its own error text** (*"the recipient x@y.com is on the suppression list"*), and that text was being logged verbatim. A fix that only removed `${owner.email}` would have left the address in the logs of exactly the failure most likely to happen — a suppressed or invalid recipient — while looking fixed.

So both messages logged from this file now pass through **`emailService.redactEmails`**, which already exists for precisely this reason, already carries the comment explaining it, and is already used by `alertService`. No new helper and no second definition of the rule.

The second line, in `reject()`, already logged the store id only — but interpolated the provider's message raw, so it had the same second half. It is redacted too: a guard that holds on one of a file's two log lines is not a guard.

**What the line still says:** the failure is reported as loudly as before, with the store id and the provider's reason. An undelivered invite leaves an approved owner unable to sign in, so going quiet would be the worse bug. The id finds the owner in one query; the address bought nothing.

### Files

| File | Why |
|---|---|
| `backend/src/services/storeOnboardingService.js` | The store id only, and both log lines redacted. |
| `backend/tests/unit/storeOnboarding.test.js` | 2 new tests: the address never reaches the logs, and the provider's own error text cannot smuggle it in. Its `emailService` mock now exposes the **real** `redactEmails` via `jest.requireActual` — the pattern `adminAlertEmails.test.js` already uses — because a mirrored regex would pass by construction and prove nothing about what ships. |
| `backend/tests/unit/storeRejectService.test.js` | 1 new test for the rejection line, same guard. |
| `docs/FOUND_ISSUES.md` | FI-401 closed; FI-406 recorded (the `storeSplit` false alarm below). |

The tests assert on **what `console.error` was actually called with**, every argument of every call joined — not on the format string. An address can arrive through either, which is the whole point.

### Verified

Targeted: `storeOnboarding` + `storeRejectService` **30 of 30**.

Mutation-checked three ways, each restored and re-verified byte-identical afterwards:

| Mutation | Result |
|---|---|
| `owner=${owner.email}` put back in the template | **2 of 24 fail** |
| `redactEmails(err.message)` → `err.message` (welcome) | **1 of 24 fails** |
| the same, on the rejection line | **1 of 6 fails** |

Swept the rest of the backend: **no other log line in `backend/src` interpolates an email variable.** FI-401 was the only one.

Full backend suite on this branch: **202 suites / 3315 tests, 1 suite / 1 test failed** in 837 s.

The one failure is **`storeSplit.test.js`, and it is a false alarm that is now FI-406.** Its privacy assertion — that no bank account number is anywhere on the payment row — is partly made with `not.toContain('7890')`, the last four of the fixture's account number. The row carries three uuids, and this run drew `order_id = af279fe5-9961-4239-9300-f93cc7e78902`, whose tail contains `7890`. **Nothing leaked.** Nothing in this PR touches payments, splits or subaccounts, and a re-run passes 19 of 19 with different uuids. Recorded rather than fixed, per the standing rule — but it is the most alarming false alarm CI could produce, so it is worth fixing soon.

Both of the baseline's usual environmental failures (`unpaidStockHold`, `partnerStoresMigration` — FI-402) **passed** in this run.

---

## 2026-12-29 — Stage 0 PR 11: the guided setup checklist in the store portal (`feat/store-setup-checklist`)

**Records FI-404. No migration, no dependency, no env var, no customer- or driver-app change, `partner_stores` stays off, nothing on production. One backend field and a portal screen — there is no OTA in this PR.**

### What this is

"Getting started": the five steps to going live, in the owner's own words, each linking to the screen that does it, with one line at the top that answers *can customers see me yet*.

### Most of the backend already existed

PR 8 built `GET /api/store-agreement/status`, which returns the five gates with the founder's approved labels and hints, and `storeApi.getShopStatus()` was already written in the portal — **and called from nowhere**. This PR is the screen it was always meant to have.

### The one thing that had to change, and why it is on the server

`getStatus` answered `live: status.sellable` — all five gates. But while the `partner_stores` switch is **off**, no partner shop is visible to any customer whatever its gates say: `customerStoreFilterSql()` emits only the is-Flash's-own check. A screen reading the gates alone would have told a shop that finished today it was live, while no customer could see it — the screen lying about the one thing it exists to answer.

So the endpoint now also returns `state`, computed from the gates **and** the switch:

| `state` | when |
|---|---|
| `exempt` | Flash's own shop |
| `live` | five gates, switch on |
| `waiting_for_flash` | five gates, switch **off** |
| `hidden` | signed off once, now failing an owner gate |
| `not_yet` | still setting up |

**`hidden` is not decided there.** "Flash signed this shop off and it is now failing something" is already defined once, in `storeReview.bucketFor()`, and it is the same condition `storeGateWatchJob` alerts on — so `getStatus` asks that function. The owner's screen, the founder's review screen and the alert cannot disagree about which shops are hidden, and a test asserts that agreement directly rather than trusting it.

`live` keeps PR 8's meaning exactly — *my side is finished* — so nothing reading it breaks, and the controller says beside it, in writing, that it is not "customers can see me". The switch read is isolated and fails closed: if it cannot be read the shop is `waiting_for_flash`, never `live`, and the five steps still render.

Why the server and not the portal: a copy of that rule in a React page could not be tested against the filter it has to agree with, and would drift. The seven architecture questions were answered for this decision in the approved plan.

### The portal

- **`/setup`, nav label "Getting started"**, owner-only (the endpoint refuses every other role with 403) and **not** behind `partner_stores` — four of the five steps are real work whether the switch is on or off, and the fifth is Flash's.
- **The nav entry sits after Orders deliberately**, so adding it does not move where an owner lands when no status is known. A test pins that.
- **Each step links to the screen that does it** — `/shop`, `/payout`, `/agreement`, `/inventory` — from one map in `utils/setupLinks.js`, with a test that every gate the backend can send has a decision recorded, so a sixth gate cannot quietly produce an item with nowhere to go.
- **Gate 5 has no link** and says why: there is no screen an owner could open, and offering one would be a lie about who does it.
- **A missing `state` is read as `not_yet`, never as `live`.** That is what makes the deploy order safe in either direction, and it is mutation-checked.

### Where an owner lands after signing in (founder's decision)

An owner whose shop is `not_yet`, `waiting_for_flash` or `hidden` lands on the checklist; `live` and `exempt` land on Orders as they always did. The status read is wrapped: any failure, any other role, any state this build does not know, and they land exactly where they did before. `getLandingRoute()` can only ever send somebody **to** the checklist — it cannot keep them off their shop.

### The exact new wording (all founder-approved, 2026-12-29)

- **live** — Your shop is live. Customers can see it and order from it.
- **waiting_for_flash** — Everything on your side is done. Flash hasn't opened partner shops to customers yet — we'll email you the day it goes live.
- **hidden** — Your shop is hidden from customers because: *{the missing steps, in the server's words}*. Fix the steps marked below and it goes back up on its own.
- **not_yet** — Your shop isn't visible to customers yet. Finish the steps below and we'll do the last one with you.
- **exempt** — This is Flash's own shop, so the partner checklist doesn't apply to it.
- **gate 5** — This last one is ours to do. We'll place one real order from your shop, check the money reaches your bank, and tick it off. You don't need to do anything.
- **"Get paid" while the switch is off** — Payouts open when Flash turns on partner shops. There's nothing to do here yet — we'll email you when you can add your bank account.

Every sentence is an exported constant, so the tests assert the real wording rather than a copy of it. Done/still-to-do is written out in words as well as ticked, because the portal has no screen-reader-only class and an owner reading quickly benefits from it anyway.

### FI-404 — the email those two lines promise does not exist

The founder's own instruction, and the reason it is recorded rather than built: two screens now promise in writing that Flash will email when partner shops open and when payouts open, and no such sender exists. It is **step 2 of the new switch-on checklist in `docs/KILL_SWITCHES.md`**: built, or sent by hand, **before** the switch is flipped — otherwise the portal has made a promise Flash does not keep, to the few shops it most needs to trust it.

### Files

| File | Why |
|---|---|
| `backend/src/controllers/storeAgreementController.js` | `state` + `partnerStoresOn`, the five states, and `visibilityState()` which asks `storeReview.bucketFor()` rather than redefining "hidden". |
| `flash-store-portal/src/pages/SetupPage.jsx` | New. The screen, and every new sentence as an exported constant. |
| `flash-store-portal/src/utils/setupLinks.js` | New. Gate key → the screen that does it, and the three landing states. |
| `flash-store-portal/src/utils/roleNav.js` | The owner nav entry, and `getLandingRoute()`. |
| `flash-store-portal/src/pages/LoginPage.jsx` | Lands an owner on the checklist when their shop is not live yet; wrapped, so a failed read costs nobody their login. |
| `flash-store-portal/src/App.jsx` | The `/setup` route. |
| `backend/tests/unit/storeAgreementController.test.js` | 8 new tests for the states, including "never live while the switch is off" and a switch that cannot be read. |
| `flash-store-portal/src/pages/SetupPage.test.jsx` | New, 16 tests. |
| `flash-store-portal/src/utils/setupLinks.test.js` | New, 8 tests. |
| `flash-store-portal/src/utils/roleNav.test.js` | New, 13 tests — the first test this file has ever had. |
| `flash-store-portal/src/pages/LoginLanding.test.jsx` | New, 8 tests: the landing wiring through the real login flow and real routing. |
| `docs/FOUND_ISSUES.md` | FI-404. |
| `docs/KILL_SWITCHES.md` | The new "Before `partner_stores` is switched on" checklist. |

### Verified

Baseline on untouched `origin/main` (4e1a789): backend **200 suites / 3289 tests, 2 suites / 29 failed** (`unpaidStockHold` 28, `partnerStoresMigration` 1 — both pass in isolation, 49/49); portal **15 files / 203 tests, all passed**.

After, on this branch: backend **200 suites / 3297 tests, 1 suite / 1 test failed** in 1153 s; portal **19 files / 248 tests, all passed** in 465 s.

The one backend failure is `feedPhase1.test.js`, which **passes in isolation, 31 of 31**, and is recorded as **FI-405**: `Feed.getComments` orders by `created_at ASC, id ASC` where `id` is a uuid, so a tie makes the order arbitrary. Nothing in this PR touches the Feed. Both of the baseline's own failures passed in this run.

**An existing test caught a real regression from this PR, and it was a good catch.** `PayoutPage.test.jsx`'s exact-array nav assertion failed when "Getting started" was added. That assertion exists precisely so a new nav entry cannot move where an owner lands (`getDefaultRouteForRole` returns `nav[0]`); it was updated, with the reason written beside it. The first portal run was 18 of 19 files for that reason; the re-run after the fix is 19 of 19.

Targeted: `storeAgreementController` 21/21 · `SetupPage` 16/16 · `roleNav` 13/13 · `setupLinks` 8/8 · `LoginLanding` 8/8 · `PayoutPage` 17/17.

Mutation checks: making the state ignore the switch fails 2 of 21 backend tests; making the page trust `live` instead of the server's `state` fails 3 of 16 page tests, including the switch-off one. Both files were restored and re-verified byte-identical.

### Left open

- **FI-404** — the switch-on email the two new lines promise. Step 2 of the switch-on checklist.
- **FI-405** — the Feed comment ordering above.

### Deploy order

Backend first (the `state` field), then the portal build. It is safe either way round: the portal reads a missing `state` as `not_yet` and never as `live`.

---

## 2026-12-29 — Stage 0 PR 10: the store sign-up alert and the digest's shops section (`feat/store-signup-alert`)

**Closes FI-354. Fixes FI-400 (the PR 9 review screen was broken in production). Records FI-401 and FI-402. No migration, no dependency, no env var, no app change, `partner_stores` stays off, nothing on production. Backend only — there is no OTA and no portal build in this PR.**

### What was wrong

A shop that applied through the store portal told nobody. `storeOnboardingController.apply()` created the `stores` row and the owner's `store_users` row in one transaction, committed, and returned `201` — with no `raise()` and no direct sender, in the controller **or** in its router (both checked, which is the rule the withdrawn FI-351 left behind). An application sat in the table until somebody happened to open the admin panel.

The digest did not cover it either. Its "Store applications" line counts `marketing_applications WHERE applicant_type = 'seller'` — the **website** "sell with us" form, which really does email on every submission (`routes/marketingRoutes.js` → `sendMarketingLeadEmail`). So the line was true and the label was misleading: it read as though it covered the portal, and it never has.

### The alert

`store_application` already existed in `ALERT_EVENTS` with `channels: []` — WhatsApp-tier — **and no call site at all**, so it reached nobody twice over. It is email-tier now, with the founder's subject: *a new shop applied through the store portal*.

It is raised **after the COMMIT, never awaited, behind a catch net** (the FI-313 pattern): the application has already succeeded, and a Resend outage must not turn a saved application into a `500` that invites the applicant to apply again.

It is raised **only on a real creation**. The duplicate-email branch returns the same `201` after a `ROLLBACK`, on purpose, so the endpoint cannot be used to test which addresses are registered — and it must not alert, or the alert would announce a shop that does not exist *and* hand that same probe to anyone who can see the founder's inbox.

The body is an id and a link:

```
Store: <uuid>
A new shop applied through the store portal.
Nothing is live: the shop and its owner's login are both switched off until you approve it.
Open: https://api.flashdelivery.co.za/admin-panel/pages/storeReview?storeId=<uuid>
```

The application itself carries five personal fields — the shop's name, the owner's name, their email, their phone number and an address. None of them is in the alert, and that is **mutation-checked**, not asserted and hoped for: putting the name, owner and email into the body makes `tests/unit/storeApplicationAlert.test.js` fail (1 of 9). The sweep in `alertStageA2.test.js` was deliberately not extended to this controller — that sweep fails a file for *reading* a personal field at all, which is right for a controller that only reports and wrong for one whose whole job is to save a name and an address (and it is the sweep whose blind spot is FI-399).

### The digest's shops section

```
SHOPS
New applications waiting for you: 2 (1 arrived today)
Shops ready for a test order: 1
Shops that lost a gate and are hidden from customers: 0
```

The three counts come from `storeReview.listForReview()` — **the same read model the admin review screen renders and the same bucketing the gate-watch alert uses**. A count written here would have been a second definition of "needs attention", free to drift from the screen the founder opens from this very email. The bucket keys are read from `storeReview.BUCKETS`, so a renamed bucket is a loud failure rather than a line that quietly reads 0 for ever.

They are **true right now**, not totals for the day: "two applications are waiting" is the useful number, where a day count would say nothing about the four still sitting there from last week. The day figure is the parenthesis, from `DigestStats.storeApplicationsToday()`.

That reader uses `tzDay()`, because `stores.created_at` is `timestamptz` — checked against `information_schema` on the test database rather than assumed, since picking the wrong one of that file's two day expressions moves everything after 22:00 SAST onto the wrong day. Mutation-checked at the boundary: swapping it to `utcDay()` fails the new 22:30 UTC test.

An unreadable read says "could not be read" rather than printing 0, through the existing `safely()` wrapper, and an unreadable section is never a quiet day.

**A shop applying today is not a quiet day**; the three bucket counts are deliberately *not* in the quiet-day rule, because they are standing state — a day on which two applications simply carried on waiting is still a quiet day. Both directions are tested.

**The relabel:** `Store applications: N` → `Seller enquiries from the website form: N`, approved by the founder. It stays in the "already email you" section, because that form really does email.

**The digest's own header comment was stale the moment this shipped** and was corrected with it: eleven WhatsApp-tier events became ten, and the five "already emailed by their own senders" became four. `store_application` was in that list of five wrongly — the sender it was credited with belongs to the website form, while the portal path alerted nobody. The count is asserted from the table itself, not from memory: ten events are instant with no channel.

### FI-400 — the PR 9 review screen was down

Found while reading for this PR, and fixed in it because this PR's alert links straight at that screen.

`services/storeReview.js` imported the pool as `const { pool } = require('../config/database')`, but that module ends with `module.exports = pool`. So the named import was `undefined`, it was the default `runner`, and **both** production callers pass no runner (`adminPanel.js`'s `storeReview` page handler). Every load threw `TypeError: Cannot read properties of undefined (reading 'query')`.

All 32 of PR 9's tests passed because every one of them passes `runner: pool` explicitly. Two tests in `tests/integration/storeReview.test.js` now call `listForReview()` and `detailForStore()` with **no runner at all** — and reverting the one-line fix makes exactly those two fail, with exactly the production error.

### Files

| File | Why |
|---|---|
| `backend/src/services/alertService.js` | `store_application` moved from `channels: []` to email-tier, with the founder's subject and a note on why it is not the website form. |
| `backend/src/controllers/storeOnboardingController.js` | Raises it after the COMMIT, un-awaited, behind a catch net, and only on a real creation. |
| `backend/src/services/eveningDigestService.js` | The SHOPS section from storeReview's buckets; the website line relabelled; the quiet-day rule; the stale header arithmetic corrected. |
| `backend/src/models/DigestStats.js` | `storeApplicationsToday()`, and `stores` added to the header's timestamptz list. |
| `backend/src/services/storeReview.js` | FI-400: the one-line pool import, with the reason it was invisible to 32 passing tests. |
| `backend/tests/unit/storeApplicationAlert.test.js` | New, 9 tests: raised once, never on a duplicate or a failure, no personal data, the link, and the applicant never waits for or suffers from the alert. |
| `backend/tests/unit/eveningDigest.test.js` | 6 new tests for the section, the relabel, the quiet-day rule both ways, and an unreadable read; `stubStats` gained the two shops reads. |
| `backend/tests/unit/storeAlertBodies.test.js` | A cross-reference to the new file, so the two body guards stay discoverable together. Comment only. |
| `backend/tests/integration/storeOnboardingAlert.test.js` | New, 3 tests: a real row is created and the alert names *that row's* id — the one thing a mocked pool cannot show. |
| `backend/tests/integration/eveningDigestCounts.test.js` | 3 new tests: the 22:30 UTC boundary for store applications, both directions, and the query against the real schema. |
| `backend/tests/integration/storeReview.test.js` | 2 new tests for the default runner (FI-400), and it now closes the app pool it pulls in. |
| `docs/FOUND_ISSUES.md` | FI-354 closed; FI-400, FI-401, FI-402 recorded. |

### Verified

Baseline on untouched `origin/main` (4e1a789): **200 suites / 3289 tests, 2 suites / 29 tests failed** — `unpaidStockHold` (28) and `partnerStoresMigration` (1), both of which **pass in isolation, 49 of 49**. The second is caused by the first: FI-402. Portal baseline: **15 files / 203 tests, all passed**.

After, on this branch: **202 suites / 3312 tests, 1 suite / 1 test failed** in 926 s — `feedModeration.test.js`, which **passes in isolation, 11 of 11**, and is recorded as **FI-403**: its `audits()` helper orders by `created_at, id` where `id` is a random uuid, so a tie in `created_at` randomises the order it then asserts. Nothing in this PR touches the Feed, `feedModeration.js`, any `admin_actions` write, or that test's fixtures (its query is scoped to that file's own admin id and comment id). The baseline's own two failures both **passed** in this run, which is FI-402 from the other side.

Targeted, each run on its own: `storeApplicationAlert` 9/9 · `eveningDigest` 24/24 · `storeReview` unit+integration 16/16 · `eveningDigestCounts` 21/21 · `storeOnboardingAlert` 3/3.

Mutation checks, because a passing assertion proves nothing on its own: personal data put into the alert body → fails (1 of 9); `tzDay` swapped for `utcDay` → fails (1 of 21); the pool import reverted → fails (2 of 16, with the exact production `TypeError`). Each file was restored and re-verified byte-identical afterwards.

### Left open

- **FI-401** — an owner's email address is logged at `storeOnboardingService.js:78`. One line, not changed here; waiting on the founder.
- **FI-402** — `partnerStoresMigration.test.js` asserts over every row in a shared database.
- **FI-399** — the alert sweep still only sees property reads. A new alert carrying personal data still needs its own body test.
- **FI-403** — the Feed moderation audit-order flake above.

---

## 2026-12-28 — Stage 0 PR 12: the shop page in the customer app (`feat/shop-page`)

**Closes FI-321's customer half. Opens nothing new. No migration, no dependency, no env var, no driver-app change, `partner_stores` stays off, nothing on production. The OTA targets runtime 1.1.0 — no native change.**

### What this is

A customer can now see *who they are buying from*, and go to that shop:

- the product card's pill is the **shop's name** (founder's decision, 2026-12-28) and tapping it opens the shop;
- the product page gains **"Sold by <shop>"**, which opens the same page, and keeps the **brand** pill that used to be on the card;
- the shop page shows the cover, logo, name, description and everything that shop has on sale.

### The endpoint that already existed

The shop itself needs **no new backend endpoint**. `GET /api/stores/:id`
(`storefrontRoutes.js` → `Store.findPublicById`) is already public, already
cached for 60 s, already returns exactly `id, name, logo_url, banner_url,
description, address` and nothing of the owner's, and already 404s for a shop a
customer may not see — under the *same* `customerStoreFilterSql` the catalog
uses. (`services/api.js`'s own header says a `/stores` endpoint "has never
existed"; that was true when it was written, and the note is now corrected
beside the new wrapper.)

### The two backend additions, and why they are in this PR

Founder's decision, 2026-12-28: both stay inside PR 12, and the backend
deploys before the OTA.

**1. `store` on every product.** A correlated `jsonb_build_object` subquery,
deliberately not a `LEFT JOIN`: `stores` and `flash_inventory` share five
column names (`id`, `description`, `is_active`, `created_at`, `updated_at`), so
joining would make every unqualified name in `PUBLIC_COLUMNS` ambiguous and
force the whole list to be rewritten. It selects **three fields only** — id,
name, logo — and `address`, `banner_url` and the owner's name, email and phone
are all on the same row, which is why the integration test writes real owner
details into every fixture shop and then asserts none of them appear in the
serialised payload.

**2. `?storeId=` on `/api/inventory`.** The shop page's product list is *the
catalog's own endpoint*, with one more parameter. That is the whole safety
argument: the same visibility rule runs, so this page cannot show a product
Home would hide. The clause is **ANDed onto** `STORE_IS_LIVE`, never ORed, and
a test reads the generated WHERE and asserts there is no `OR` in it — because
an OR there would turn the shop page into a way to read a suspended shop's
catalog by guessing its id. Two more tests ask for a hidden shop **by id**,
with its product provably present in the table, and assert an empty list.

A malformed `storeId` is a **400, not an ignored filter**. Ignoring it would
answer a shop page with the whole catalog, presenting other shops' goods as if
they were this shop's — a wrong answer is worse than a refusal. (It is also a
bound parameter against a `uuid` column, so an unchecked value would otherwise
surface as a 500 from Postgres.)

No cache change was needed: `cacheKeyFor` already keys on the full
`originalUrl`, so `?storeId=` is part of the key.

### The compatibility promise

The build in TestFlight (1.1.0) reads the top-level `storeId: "flash_closet"`
and sends it back when it places an order. It is **unchanged**, and the new
per-product `store` object sits alongside it. A test asserts both the literal
and the comment that explains why it cannot be removed, so the reason cannot be
lost. FI-396 retires it deliberately, once every installed build reads the new
field.

### Degrading silently, so the OTA is safe in either order

`normaliseStore` answers `null` for anything that is not a complete shop, and
every screen treats `null` as "no shop to show":

| | with `store` | without it (older backend, or cached products) |
|---|---|---|
| Card pill | the shop's name, tappable | the brand, exactly as today |
| Product page | "Sold by <shop>" | the line is absent |

So the OTA is correct against the backend before *and* after it deploys, and
against products cached from before the update.

### The shop-filter row: removed, not fixed

Founder's decision 5 allowed either. **Removed**, because the shop page
replaces it: the card's pill is the shop's name and tapping it opens that shop,
so a filter row would be a second, parallel way to do the same thing. It was
also dormant and would have been wrong if it had ever woken up — it built its
chips from `product.storeId`, which `/api/inventory` never sent, so it never
rendered; had it rendered, the chips would have read as raw store **ids**.

Its test, `HomeScreen.test.js`'s *"the store filter row uses the same
fixed-height chip style"*, is **deleted and replaced** by three tests: that no
such row exists, that the pill navigates, and that a product with no shop keeps
a plain brand pill that does not navigate.

One other thing changed in that file while doing it: its navigation mock was
`useNavigation: () => ({ navigate: jest.fn() })` — a fresh spy on every call,
which no test could see into. It is now one stable `mockNavigate`.

### 404 against a lost connection

The shop page tells them apart on purpose. A **404** is the server's final
answer — suspended, gate lost, or never existed — and offering "Try again"
there would be a lie; it shows *"This shop isn't available right now"* with
"Back to shopping" and no retry. **Anything else** gets the same calm
`LoadErrorState` with "Try again" that every other screen uses. A 404 from
either read (the shop or its products) gives the unavailable answer, because a
shop whose products are refused is a shop the customer may not see.

A shop that exists with nothing on sale is a **third** state: the shop is still
shown, with *"Nothing on sale here yet"*.

### Files changed

**Backend.** `src/models/Inventory.js` (the `store` subquery, the `storeId`
clause, the two query strings collapsed into one so the placeholder numbering
cannot drift), `src/controllers/inventoryController.js` (the `storeId`
parameter, its 400, and the literal's comment), `src/utils/productCatalog.js`
(`publicStore`, and `store` on the public shape).

**App.** New `screens/StoreScreen.js`; `services/products.js`
(`normaliseStore`, `store` replacing the always-null `storeId`,
`fetchStoreProducts`), `services/productCard.js` (`cardPill`),
`services/api.js` (`stores.getById`), `components/HomeProductCard.js` (the pill
is the shop, and tappable), `screens/HomeScreen.js` (the filter row removed,
`openStore` added), `screens/ProductScreen.js` ("Sold by"), `App.js` (the
`Store` route in `ShopStack`).

**Tests.** New `backend/tests/integration/shopPage.test.js`,
`backend/tests/unit/shopPageApi.test.js`,
`flash-user-app/__tests__/StoreScreen.test.js`,
`flash-user-app/__tests__/ProductSoldBy.test.js`. Modified
`backend/tests/unit/storeComingSoon.test.js` (its exact-equality options
assertion gained `storeId: null` — that assertion exists precisely to catch a
new option reaching the model unnoticed, and it did),
`flash-user-app/__tests__/HomeScreen.test.js`, `products.test.js`,
`productCard.test.js`, `ComingSoonScreens.test.js` (the dead `storeId` fixture
key).

### Verification

- **Backend, before (`origin/main` 7b24c84):** 192 suites / 3180 tests, 1 suite
  / 28 tests failed (`unpaidStockHold`, a `beforeAll` DB connection timeout;
  **passes 28/28 alone**).
- **Backend, after:** **194 suites / 3220 tests, all passed**, 561 s (147 unit + 47 integration suites; 2 new suites, +40 tests over the baseline's 3180). The baseline's `unpaidStockHold` timeout did **not** recur.
- **App, before (`origin/main` 7b24c84):** 50 suites / 461 tests, 1 test failed
  (`FeedScreen`, "feed_enabled false", a 30 s timeout; **passes 22/22 alone**).
- **App, after:** **52 suites / 508 tests, all passed**, 198 s (2 new suites, +47 tests over the baseline's 461). The baseline's `FeedScreen` timeout did **not** recur, which supports the reading that it was load, not logic.
- **Portal:** not touched by PR 12.
- **Schema fact checked rather than assumed:** `flash_inventory.store_id` is
  **NOT NULL**, defaulted to Flash Closet's id. So every product row has a shop
  and the pill is never blank for a real product. A test asserts the constraint
  is real, not just declared. (`store` is still defensively nullable because
  `models/Feed.js` embeds products through the same `toPublicProduct` from its
  own query, which does not select the subquery — correct and harmless, since
  the Feed post itself already names the shop. Reaching the shop from the Feed
  stays FI-398.)
- **Not verified, and cannot be here:** how the page looks on a device. Every
  state is asserted in a test (cover, cover fallback, logo, logo fallback,
  description present and absent, empty, unavailable, error, loading), but
  nothing here renders on a phone, so **I could not verify the visual design.**

### Risks

- **The card looks different to every customer after the OTA.** The pill reads
  "Flash Closet" instead of the garment's brand. That is the intended change;
  the brand is on the product page.
- **A new public query parameter.** It only narrows, which is asserted four
  ways, but it is new customer-facing surface.
- **One more correlated subquery per catalog row.** `/api/inventory` is the
  highest-traffic read in the app; the subquery is a primary-key lookup on
  `stores` and the route is cached for 60 s, but it is not free. FI-393 is
  unchanged.
- **Deploy order:** the backend first, then the OTA. The app degrades silently
  either way, so the order is a preference, not a requirement.
---

## 2026-12-28 — Stage 0 PR 9: the admin store review screen, FI-371 and FI-374 (`feat/store-review-screen`)

**Closes FI-371 and FI-374. Opens FI-396, FI-397, FI-398, FI-399. No migration, no dependency, no env var, no app or portal change, `partner_stores` stays off, nothing on production.**

### What this is

One admin page that answers two questions — *which shops need me?* and *what is
the state of this shop?* — plus the two issues that were deliberately parked
for it.

Built as a **custom AdminJS page**, the same pattern `userLookup` and
`fleetClusters` already use: a server-side handler does every read,
`adminComponents/StoreReview.jsx` only renders it. The `stores` resource's
list, show and edit are untouched.

### Every action is a link, not a post

The seven store actions already exist on the resource, and three of them need a
typed value. Re-rendering those forms on the review page would put the field
names and the warning copy in a second place that **no test in this repo can
catch drifting** — nothing here renders an AdminJS panel. So each button
navigates to the action's own URL, exactly as clicking it in the record menu
does, and the form the founder fills in is the one that is already proven. One
page transition per action; one definition of every write and every form.
(Approved by the founder, 2026-12-28.)

### The gates are read, never restated

`storeReview.listForReview()` is **one set-based query** whose five gate
columns are built from `storeGates.gateSql`'s own fragments — not N calls to
`gateStatusForStore`, which would be an N+1 on a page the founder opens
repeatedly. The three buckets are then derived in JS from those same booleans:

| Bucket | Definition |
|---|---|
| New applications | `status` is one of `Store.STORE_STATUS_TRANSITIONS.approve` — derived, not written out again, so the bucket and the action's own `isAccessible` cannot disagree |
| Ready for a test order | approved, not Flash-owned, gates 1–4 pass, gate 5 missing, **no window already open** |
| Lost a gate | approved, not Flash-owned, gate 5 **passes**, something else now fails |

"Lost a gate" is deliberately the same condition `storeGateWatchJob` alerts on,
so the screen and the alert cannot disagree about which shops are hidden.

Three small additions to `storeGates.js` keep that honest:
`activeProductCountSql` (one definition of "on sale", now read by gate 4,
`gateStatusForStore` and the review list), `GATE_ADMIN_LABELS` (Flash's words
for the same five gates — labels, not rules), and `anyOpenWindowSql`, which
answers "is this shop mid-test" for the back office. **That last one carries a
loud warning and a test**: it drops the single-viewer pairing that makes a test
window safe, so a customer filter built on it would show an unfinished shop to
every customer. The refactor of gate 4 was proved byte-identical — the
generated customer filter is character-for-character what it was.

### What the screen shows, and what it will not

The application details, the status, the five gates, the pin as a **"Check on
Google Maps"** link, the bank as **bank name + ••••last4 + account name only**,
the agreement version and date, the active product count, the window and
test-order state, and the last ten events from `store_actions` and
`admin_actions`.

Every query selects an explicit allowlist. The things this screen must never
render are all one `SELECT *` away, so `tests/integration/storeReview.test.js`
asserts against the **real serialised payload, with real rows present**, that
it contains no subaccount code, no account number, no `provider_response`, no
token and no password hash — and that the shop whose code it is looking for
really does have bank details, so the test cannot pass by looking at nothing.

### FI-371: the pin can never be blanked

`nullifyEmptyNonTextFields` writes NULL for a cleared number field, `lat`/`lng`
are editable, and since PR 2 a store without coordinates has **every order
refused**. For Flash Closet that is every order Flash takes.

`guardStoreCoordinates` runs **after** that hook — the NULLs it guards against
are the ones that hook produces, so the order is load-bearing here (unlike
`validateInventoryPrices`, where it is not). Five paths: both blank → the
columns are dropped and the stored pin kept; one of the two → refused; a pair →
validated with `isValidCoordinate` and `isWithinNelsonMandelaBay`, **the same
two checks the store portal's own pin write uses**, so the two ways a pin can
be set cannot disagree; a store with no pin yet can still be given one by hand,
which it has to be able to be; and Flash Closet follows the same rules, so a
blank or untouched form can never move it while a deliberate valid pair still
can.

### FI-374: three silent changes now speak

| Event | What it says |
|---|---|
| `store_pin_moved` | the store id and "check it on the review screen" — **no coordinates** |
| `store_bank_changed` | the store id, the bank code and ••••last4 |
| `store_subaccount_deactivate_failed` | the store id — **never the subaccount code** |

All three link to the review screen, which is where the founder acts on them.

**The no-coordinates rule needed a real test, and finding that out was the most
useful thing in this PR.** `lat` and `lng` are already in
`alertStageA2.test.js`'s FORBIDDEN list, so adding the two controllers to that
sweep looked sufficient. It is not: the sweep matches **property reads** only,
and `updateLocation` destructures `const { lat, lng } = req.body`, so `${lat}`
is invisible to it. Proven by putting the coordinates back in — the sweep still
passed 26 of 26. `tests/unit/storeAlertBodies.test.js` now captures the real
`raise()` argument and reads the body; with coordinates added back **it fails,
2 of 6**. The sweep's blind spot is FI-399, and it affects any alert that reads
a personal value into a local variable first — which is the normal way to write
one.

### Finding 1: the rejection reason, and the email that never existed

Two things were broken, not one. `rejectStore` and `suspendStore` were
`component: false`, which renders a confirm dialog with **no form** — so
`request.payload.reason` was always `undefined` and `stores.rejection_reason`
was always written NULL. The column's whole purpose had never once been
exercised. And nothing was ever sent to the applicant.

Both now work: the two actions share the existing `StoreGateAction` form table
(a `multiline` entry rendering the same `TextArea`, `maxLength={1000}`, that
the return actions use), each handler returns early on the GET that renders the
form, and `sanitiseAdminReason` strips control characters and caps at 1000
characters server-side as well. `StoreOnboardingService.reject` then emails the
applicant.

The email is the **only** one in this codebase whose body carries admin-typed
text going to someone outside Flash, so the reason is escaped with
`escapeHtmlLite` in the HTML part and tested with real markup, a real
`<script>` tag and a real link with an `&` in its query string. Markup is not
stripped on the way in — it is escaped at the point of use — so what is stored
is what was typed.

The notice says what actually happened: emailed, **no address on file** (which
is production's real state for Flash Closet, where `owner_email` is NULL), or
the email did not go out. A mail failure never undoes the rejection.

### Finding 2: the lifecycle audit insert

`AdminAction.logStrict()` — the same INSERT, awaited and throwing. The four
lifecycle actions use it; `log()` is unchanged for its other 33 callers
(FI-397).

**The notice wording is load-bearing, and the founder corrected mine.** The
change has already committed by the time the audit runs, so "the store was not
changed" would be false. It reads: *"The change was saved, but its audit record
could not be written. Check this store's status before doing anything else."*
A test asserts both that wording and that `logStrict` cannot be reached without
the state change having happened.

### Files changed

**New:** `src/services/storeReview.js` (the read model, the three buckets, the
admin link), `src/adminComponents/StoreReview.jsx` (the page), and five test
files — `tests/unit/storeReview.test.js`, `adminStoreCoordinates.test.js`,
`storeRejectionEmail.test.js`, `storeRejectService.test.js`,
`storeAlertBodies.test.js`, plus `tests/integration/storeReview.test.js`.

**Modified:** `src/services/storeGates.js` (the three additions),
`src/models/AdminAction.js` (`logStrict`), `src/adminPanel.js` (the page, the
hook, the two forms, the four audits, `sanitiseAdminReason`, `auditLifecycle`),
`src/adminComponents/StoreGateAction.jsx` (two form entries, `TextArea`),
`src/services/emailService.js` (the rejection email),
`src/services/storeOnboardingService.js` (`reject` sends it),
`src/services/alertService.js` (three events),
`src/controllers/storeProfileController.js` and `storePayoutController.js` (the
three `raise` calls), `tests/unit/alertStageA2.test.js` (two files added to the
sweep), `tests/unit/adminJsonbFields.test.js` (the exact hook-order assertion
for `stores.edit` now includes `guardStoreCoordinates`, with the reason the
guard must stay last written beside it), `docs/FOUND_ISSUES.md`,
`docs/WORKLOG.md`.

### Verification

- **Backend, before (`origin/main` 7b24c84):** 192 suites / 3180 tests, **1
  suite / 28 tests failed** — `unpaidStockHold`, a `beforeAll` DB connection
  timeout under load, which **passes 28/28 alone**. Environmental, not logic:
  the run took 730 s against PR 8's 352 s, and **C: is 97% full with 9.0 GB
  free**, which is reported to the founder.
- **Backend, after:** **198 suites / 3249 tests, all passed**, 552 s (151 unit + 47 integration suites; 6 new suites, +69 tests over the baseline's 3180). The baseline's `unpaidStockHold` timeout did **not** recur in either full run of this branch, which supports the reading that it was load, not logic.

  The first full run caught one failure the targeted suites could not:
  `adminJsonbFields.test.js` asserts the `stores.edit` hook chain **by exact
  array equality**, so appending `guardStoreCoordinates` broke it. That is the
  test doing its job — the assertion is there so a hook cannot be added or
  reordered silently. Updated, with the reason the guard must come last
  recorded next to it.
- **Portal, before and after:** 15 files / 203 tests passed. PR 9 touches no
  portal file.
- **App:** not touched by PR 9. Its baseline (50 suites / 461 tests, 1 timeout
  failure that passes alone) is recorded in PR 12's entry.
- **Mutation checks, both run for real:** the alert sweep does **not** catch
  coordinates put back into the alert body (26/26 still pass — FI-399); the new
  `storeAlertBodies` test **does** (2 of 6 fail). The gate-4 refactor was
  checked by generating the customer filter from both the old and new file and
  comparing: identical.
- **Not verified, and cannot be here:** the panel's own UI. `StoreReview.jsx`
  is a real AdminJS component registered the same way as the six that already
  work, and everything it renders comes from a handler whose output is tested —
  but nothing in this repo renders an AdminJS panel, so **I could not verify
  that the page or the two new forms actually render.**

### Risks

- **`guardStoreCoordinates` sits on a form an admin uses to fix things.** It
  refuses a half-filled pair, which is the point, but it also means an admin
  cannot deliberately clear a pin any more. That is the fix, not a side effect
  — and no path to clearing one remains, by design.
- **Rejection emails are new outbound mail to real applicants.** The reason is
  shown verbatim; the form says so in capitals.
- **A failed audit cannot undo a committed lifecycle change.** The notice is
  honest about it; genuine atomicity needs the audit row written inside each
  service's own transaction, which is four working services and a separate
  proposal.
- **The review list is one query with five correlated subqueries per store.**
  Fine at admin scale; FI-393 is unchanged.

---

## 2026-12-28 — Stage 0 PR 8: the store agreement and the five gates (`feat/store-agreement-gates`)

**Closes nothing outright; enforces FI-326 in code. Opens FI-393, FI-394, FI-395. No migration, no dependency, no env var, no customer- or driver-app change, `partner_stores` stays off, nothing on production.**

### The two deadlocks this PR had to solve

**1. The owner cannot act before approval.** `authenticateStore` refuses any store whose
`status` is not `approved`, and `storeOnboardingController` leaves the owner's account
inactive with no password until approval mints the invite token. Four of the five gates
are owner actions — so gating **approval** on them would have deadlocked every
application: no login before approval, no approval before four logged-in actions.

Founder decision (2026-12-28, option A): `approveStore` keeps its meaning — *your
application is accepted, come and set your shop up* — and gains no gate. The five gates
decide **customer visibility** instead, and gate 5 (Flash's own mark) is the go-live
decision.

**2. Gate 5 could never be satisfied.** The test order proves real split money reaches
the store's bank, but a store is invisible and unorderable until all five gates hold,
gate 5 included. Solved with a named, 60-minute **test window** in `admin_actions`
(`metadata` is jsonb, so no schema change): one admin-named customer account can see and
order from one store that passes gates 1–4. Nobody else can. Neither mechanism first
suggested existed — `users` has no staff or test flag and `feature_switches` is
`(key, enabled)` with a CHECK on the key — so both would have been migrations.

### What was built

**The gates, one definition, two consumers.** `services/storeGates.js` holds the five as
SQL fragments: a pin, an **active** subaccount, an acceptance of a **non-draft**
agreement version, **3** active non-coming-soon products, and the
`store_test_order_verified` mark. `partnerStoreSellableSql` answers "may a customer see
this?" and `gateStatusForStore` answers "which gates does this shop still fail?", from
the same constants, so the filter and the checklist cannot disagree.

**Enforced in exactly one place.** `services/partnerStores.js`'s `customerStoreFilterSql`
is the single enforcement point, and the catalog, the storefront, the Feed and checkout
already call it — so none could be forgotten and none had to change to gain the gates.
With the switch **off** it emits exactly what it did before this PR, so the cost on
production today is zero.

**A store that loses a gate hides itself**, with no admin action — the same mechanism, in
the same clause, as a suspended store. `jobs/storeGateWatchJob.js` (hourly) exists so
that hiding is never silent: `store_gate_lost`, once per shop per set of missing gates
per 24 hours. **Orders already placed are untouched** — the filter is only consulted
when a customer reads a catalog or `Order.create` validates a new basket; nothing in
assignment, tracking, completion, cancellation or refunds consults store visibility at
all. Proven end to end in `tests/integration/storeGates.test.js`.

**The agreement.** `services/storeAgreementText.js` carries the placeholder's Part A and
all twelve Part B clauses; `services/storeAgreement.js` holds the version rules — a
**draft never counts**, a **30-day grace window** after a real version is published, and
**a grace window cannot rescue a draft**. Publishing the real text is two edits, written
down in `docs/STORE_AGREEMENT_PLACEHOLDER.md`. The portal's `/agreement` page is
owner-only, shows the draft banner **from the backend** (so the warning travels with the
text it warns about), and says plainly that ticking a draft does not make the shop live.

**The test window.** One open window per store; **a second is refused, not swapped**
(swapping would hand visibility to another account mid-test and leave two "opened" rows
whose order decides who could see what). Expiry is judged **in SQL against `now()`**; the
cached "any window open anywhere" boolean may only ever short-circuit the clause away,
never grant, and it fails to `false`. **The shared cache cannot be poisoned:**
`middleware/cache.js` now keys on `req.userId || req.testWindowUserId`, so the test
account's answer is stored under its own key and the public key never holds a
not-yet-live store. `middleware/storeTestWindow.js` supplies that field on the two public
reads — only when a window is open somewhere, only for a valid, unrevoked **customer**
token, and it never sets `req.userId`.

**"Test order verified" verifies.** It refuses unless all five of: the order's store is
this store, its user is the window's user, it was created inside the window, it is paid,
and its payment shows PR 7's split with `split_mismatch = false` and observed subaccount
cents equal to the expected store share. The checks, the order id, the payment id and the
cents go into the mark's metadata. The insert deliberately does **not** go through
`AdminAction.log`, which swallows its errors — right for an audit trail, wrong for a
load-bearing gate.

### Two bugs found while building, and fixed here

1. **A timezone trap that passes in production and fails locally.** `orders.created_at`
   is `timestamp WITHOUT time zone` while `admin_actions.created_at` is `timestamptz`;
   comparing them as JavaScript Dates shifts the naive one by the Node process's own UTC
   offset — zero on Render, two hours on a South African laptop. The window-membership
   check now happens in SQL, where Postgres converts the naive value with the same
   session TimeZone that wrote it. **Caught by the integration test, not by reasoning.**
   The wider trap is FI-395.
2. **The three admin actions could never have worked.** An AdminJS record action with
   `component: false` renders a confirm dialog with **no form**, so
   `request.payload.customer_email` / `order_number` would always have been empty. They
   now use the proven component pattern — `adminStoreGateActions.js` plus
   `adminComponents/StoreGateAction.jsx`, like the refund and return actions — and each
   handler returns early on the GET that renders the form.

### How the founder uses it

1. Admin panel → the store → **Open test window**, with the test account's email. Refused
   unless gates 1–4 already hold, and refused if a window is already open. Alert:
   `store_test_window_opened`.
2. Place a **real** order from that account in the customer app. It uses the normal
   checkout and PR 7's real split; `orders` carries no test flag, so this alert and the
   `admin_actions` rows are the audit trail. Alert: `store_test_order_placed`.
3. Check the money reached the shop's own bank account.
4. Admin panel → **Test order verified**, with the order number. The five checks run; if
   they all pass the mark is written, the window is closed, and — if the other four gates
   hold — the shop is live to customers.

**On production none of this can run yet**, because the agreement is a draft and a draft
satisfies no gate: no partner store can be visible and no window can be opened (FI-326).
That is intended.

### Files changed

**The gates and the agreement (new)**

- `backend/src/services/storeGates.js` — the five gates, once: the constants
  (`MIN_ACTIVE_PRODUCTS = 3`, `TEST_WINDOW_MINUTES = 60`), the five SQL
  fragments, `partnerStoreSellableSql` (what a customer may see),
  `gateStatusForStore` + `describeMissing` (what the owner is told), the test
  window's SQL, and the 15-second "any window open" cache.
- `backend/src/services/storeAgreementText.js` — the agreement's words only,
  Part A's summary and all twelve Part B clauses. Separate from the rules
  because the text is the part a lawyer rewrites.
- `backend/src/services/storeAgreement.js` — the version rules: `CURRENT`
  (`draft-0`, `draft: true`), `PREVIOUS`, `GRACE_DAYS = 30`, and
  `acceptableVersions()`, which returns nothing at all while the current
  version is a draft.
- `backend/src/services/storeTestWindow.js` — opening, closing, finding and
  **verifying**; every refusal is a `TestWindowError` with a sentence the admin
  can act on.
- `backend/src/middleware/storeTestWindow.js` — sets `req.testWindowUserId` on
  the two public reads, for a valid unrevoked customer token that holds an open
  window. Never sets `req.userId`, never blocks a read, fails closed.
- `backend/src/controllers/storeAgreementController.js` — GET the agreement,
  GET the five-step checklist, POST accept (the version comes from the server,
  never the request).
- `backend/src/routes/storeAgreementRoutes.js` — owner-only, behind
  `store_portal_writes` and the write limiter.
- `backend/src/jobs/storeGateWatchJob.js` — the hourly watch, with 24-hour
  de-duplication per shop per set of missing gates.
- `backend/src/adminStoreGateActions.js` + `backend/src/adminComponents/StoreGateAction.jsx`
  — the three admin actions (open, close, verify) and the one form they share.

**Wired in (modified)**

- `backend/src/services/partnerStores.js` — `customerStoreFilterSql` now adds
  the gate clause when the switch is on, and takes a `viewerId` for the window.
  **The one enforcement point.**
- `backend/src/middleware/cache.js` — new `cacheKeyFor(req)`, keyed on
  `req.userId || req.testWindowUserId`, so a test window cannot poison the
  public catalog's shared cache.
- `backend/src/models/Inventory.js`, `Store.js`, `Feed.js`, `Order.js` — pass a
  viewer through to the filter. `Feed.js` had six bare calls; all six now pass
  one, checked by grep (6 → 0).
- `backend/src/controllers/inventoryController.js`,
  `storefrontController.js` — pass `req.testWindowUserId || null`.
- `backend/src/routes/inventoryRoutes.js`, `storefrontRoutes.js` — mount
  `storeTestWindowContext` **before** `cache(60)`, so the key is right before
  the cache is consulted.
- `backend/src/controllers/orderController.js` — after a successful create,
  note a test order if one was placed in a window (fire-and-forget, `.catch`).
- `backend/src/services/alertService.js` — three new INSTANT+EMAIL events:
  `store_gate_lost`, `store_test_window_opened`, `store_test_order_placed`.
- `backend/src/server.js` — mounts `/api/store-agreement`, registers
  `store-gate-watch` (hourly).
- `backend/src/adminPanel.js` — the three store-gate actions, now from the
  module, with the shared component registered.

**Portal**

- `flash-store-portal/src/pages/AgreementPage.jsx` (new) — the agreement, the
  draft banner and the five-step checklist.
- `flash-store-portal/src/App.jsx`, `src/utils/roleNav.js`,
  `src/services/api.js` — the owner-only `/agreement` route, its nav entry and
  the three calls.

**Tests (new)**

- Unit: `storeGates`, `storeAgreement`, `storeAgreementController`,
  `storeGateWatchJob`, `adminStoreGateActions`, `storeTestWindowMiddleware`,
  `storeTestWindowCache` (the cache-leak proof, driving the real middleware
  against a fake redis).
- Integration: `storeGates` (the gates, the draft rule, losing a gate, and
  orders already placed carrying on), `storeTestWindow` (the refusals, the
  pairing, the five verify checks, expiry, idempotent close).
- `backend/tests/helpers/storeGates.js` — the shared "make this store
  sellable" helper, so older suites keep testing their own subject.
- Portal: `AgreementPage.test.jsx`.

**Tests updated, with the reason written in each**

- `alertStageA2` (the three new files added to its FILES list),
  `cronRegistration` (19 → 20 jobs), `storefrontController` and
  `storeComingSoon` (the new `viewerId` argument), `partnerStoresCardOnly` (the
  filter's output with the switch on), `partnerStoreVisibility` and
  `storeProfile` (they order from a partner store, so they now satisfy the
  gates), and the portal's `PayoutPage` (its exact owner-nav list gained
  'Agreement').

**Docs**

- `docs/FOUND_ISSUES.md` — FI-393, FI-394, FI-395 recorded; FI-326 now notes
  that it is enforced in code.
- `docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md` — §5.5 corrected, new
  §5.6 on the two deadlocks, PR 8 marked Built.
- `docs/KILL_SWITCHES.md` — `partner_stores` is necessary but not sufficient.
- `docs/CRON_JOBS.md` — 18 → 20 (added `store-gate-watch` and the
  previously undocumented `evening-digest`).
- `docs/STORE_AGREEMENT_PLACEHOLDER.md` — where the text lives, and the two
  edits that publish it.

### Risks

- **The filter is one clause heavier.** With `partner_stores` **off** the SQL is
  byte-for-byte what it was, so production is unaffected today. With it on,
  every customer-facing store query carries five correlated subqueries per row
  — fine at tens of stores, and FI-393 records the index/materialisation work
  before thousands.
- **A gate can hide a live shop without anyone pressing anything.** That is the
  decision, and the alert plus the portal's reason message are what keep it from
  being silent — but a store that deactivates its third product disappears from
  the catalog within the hour, and only the alert says why.
- **The test window is a real hole in the gate, by design.** It is narrow (one
  store, one named account, 60 minutes, closed by verification) and it cannot
  reach the shared cache — but while one is open, an unfinished shop is
  orderable by that account for real money.

### Verification

- **Backend, before (origin/main `b4e1b75`):** 183 suites / 3054 tests, **1 failed** —
  the pre-existing `storePayout` audit race, now FI-394 (that file passes 20/20 alone).
- **Backend, after:** **192 suites / 3180 tests, all passed** (352 s), against the local
  Docker Postgres. The `storePayout` race did not reproduce in this run; it is
  order- and timing-dependent, so this is not evidence it is gone — FI-394 stays open.
- **Portal, before:** 14 files / 194 tests passed. **After:** **15 files / 203 tests, all
  passed** (189 s). The extra file is `AgreementPage.test.jsx`.
- **The first full run failed 9 suites / 30 tests, and all of it was dealt with:** three
  migration-rollback suites failed on rows left behind in the local test database by an
  earlier aborted cleanup of my own (cleaned; they pass); four suites pinned the
  pre-PR-8 rule (`customerStoreFilterSql` returning `''` with the switch on, the two
  public controllers called without a viewer, 19 cron jobs) and were updated with the
  reason written in; two integration suites order from a partner store with the switch
  on and now need the gates, so `tests/helpers/storeGates.js` was added — real rows for
  all five, plus the stand-in for publishing the agreement — rather than restating the
  gates in each file.
- **The portal's first full run failed one test** for the same kind of reason:
  `PayoutPage.test.jsx` asserts the owner's nav list exactly ("Nothing else
  moved"), and PR 8 adds `Agreement` to it. Updated with the reason written in;
  the re-run above is clean.
- **Not verified, and cannot be here:** the admin panel's own UI. `StoreGateAction.jsx`
  is a real AdminJS component built on the same pattern as `RefundOrder.jsx` and
  `RejectReturn.jsx` and registered the same way, and its handlers are unit-tested
  without AdminJS — but no test in this repo renders the panel, so the form itself is
  proven only by that precedent. **I could not verify it renders.**

### Open

- FI-393 (the per-row gate subquery cost at thousands of stores), FI-394 (the audit
  race), FI-395 (the naive/`timestamptz` comparison trap) — all recorded, none fixed.
- Turning `partner_stores` on is still gated on FI-326, and now provably so.

---

## 2026-12-28 — FI-382: only a whitelist of a provider payload is stored (`fix/fi382-provider-response`)

**Closes FI-382. Opens FI-391. Corrects the FI-389 comment in `orderChargeService`. No migration, no dependency, no env var, no app or portal change, nothing on production.**

### The problem

`payment_refunds.provider_response` stored Paystack's **whole** refund response.
Probed against the real test API on 2026-12-28, that payload carries a full
`customer` object — `first_name`, `last_name`, `email`, `phone`,
`international_format_phone`, `metadata`, `customer_code`, `risk_action` — a
nested `transaction` with its own customer and card `authorization`, and the
Paystack dashboard user's email in `refunded_by` / `merchant_note` /
`initiated_by`. FI-382's first write-up named only the dashboard user's email;
**the customer's own details are the bigger part of it**, and the FI has been
corrected. `payout_transactions.provider_response` is the same problem with the
driver's bank account in `recipient.details`.

Nothing was exposed by an API — only the admin panel reads these tables — so this
is stored data that should never have been there, not a leak.

### What changed

`src/utils/providerResponse.js` (new) exports `safeRefundResponse` and
`safeTransferResponse`. They are **whitelists, never blacklists**: a blacklist
would carry the next field Paystack adds, and the `refund.processed` webhook body
has never been verified against the real provider, so nothing may assume a shape.
The envelope is preserved and `data` whitelisted inside it, so an old row and a
new row read the same way — and so the cleanup of existing rows produces exactly
what the code produces. `transaction` is reduced to its id, a transfer's
`recipient` to its `recipient_code`.

`bank_reference` is **kept**, by founder decision: it is the *bank's* reference
for the refund, what a customer quotes to their bank when chasing one.

Four write sites were rewritten — `refundService.submitToPaystack` and
`finalizeRefund`, and both `payout_transactions` writes in `payoutService`. The
other three writes to these columns store only values Flash generates itself
(`{error: message}` and the `acceptedByPaystack`/`refundId` marker) and are
unchanged.

`provider_response` was added to the admin panel's `SENSITIVE_FIELDS`. The code
fix only governs rows written from now on; **this is what stops the panel
rendering a customer's details out of a row that already exists**, and the
AdminJS `show` view for `payment_refunds` has no `showProperties` restriction.

### Every reader was found first, so nothing could break silently

| Reader | What it reads |
|---|---|
| `paymentReconciliationJob.js:296-302` (orphan adopt) | `acceptedByPaystack`, `refundId` |
| `paymentReconciliationJob.js:310-316` (orphan fail) | `acceptedByPaystack`; writes `orphaned` |
| `Return.js:729-731` | `acceptedByPaystack` |
| the AdminJS `show` view | every column — now stripped |

**Every key any code reads is one Flash writes itself, never one of Paystack's**,
so a whitelist of Paystack's keys cannot break them. `readAttempt` does `SELECT
*`, so the row does flow out of the service, but every consumer
(`orderController.js:613`, `adminRefundAction.js:49-52`, `Return.js:369,652`)
reads only `status`/`id`/`amount`/`reason`. Nothing logs, alerts or Sentry-ships
the payload. Nothing reads `payout_transactions.provider_response` at all (only a
`SUM(amount)` in `Admin.js:182`).

### Also in this PR

- **The FI-389 comment in `orderChargeService.describeSplit` corrected.** It said
  a swallowed abort makes "the COMMIT that follows silently ROLLBACK". Measured
  against the real database, that is not what happened there: a query *follows*
  the recompute, so that query throws `25P02 current transaction is aborted`,
  `applyOrderCharge` threw, and the charge was left to a retry. A silent ROLLBACK
  happens only when COMMIT is the very next statement — which is what FI-384 did
  in `refundService`. Both are wrong; only that one loses the row.
- **FI-391 recorded, not fixed:** `email_events.payload` stores Resend's whole
  webhook event. It is the same shape of problem, but there some of the personal
  data is deliberate (`recipient` has its own column on purpose), so it needs a
  founder decision on retention before a shape is chosen.

### Existing rows

**Deliberately untouched by this PR.** The founder counted production read-only
on 2026-12-28: `payment_refunds` has **1 row in total**, and it holds a
`customer` object with an email (the refund of 23 Dec); `with_refunded_by = 0`;
`payout_transactions` has **0 rows**. The cleanup is
[`PROD_MIGRATIONS.md` §10.1](PROD_MIGRATIONS.md) — a read-only dry run,
then the UPDATE — to be applied by the founder after step B's backup.

### Verification (real numbers)

- **Full backend suite, before:** 182 suites / 3044 tests passed on `e3dfc53`
  (the founder's stated baseline, and PR 7's final number).
- **Full backend suite, after: 183 suites / 3054 tests passed, 0 failed**
  (449.1 s) — exactly the one new suite and its ten tests.
- `tests/unit/providerResponseNoLeak.test.js` (10 tests) uses the real payload
  shape with an `account_number` **injected on purpose**, to prove the whitelist
  drops a key it has never heard of rather than only what it was told to remove.
  It searches the whitelisted object, the SQL parameters actually passed to
  `payment_refunds`, and captured `console.*` output for every sensitive string,
  and pins the three readers.
- **The cleanup SQL was checked against the code, not trusted.** Its first
  version diverged on a `{data: null}` row — it kept `message` where
  `safeRefundResponse` would not. Rewritten so the envelope keys survive only
  when there is a real envelope, then both statements were run on **ten**
  synthetic rows covering every shape, in the **local** Docker database, inside a
  transaction that was rolled back, and each result compared against what
  `safeRefundResponse` returns for the same input: **all ten match**. 5 rows
  changed, each matching its own dry run; no marker row and no NULL row touched;
  no sensitive string survived; **a second run changed 0 rows**.
- **Not re-run, and why:** the store-portal suite. No portal, app or shared file
  is in this diff (`git diff --stat` is four backend files, one new backend
  module, one new backend test and three docs).
- **Could not be verified:** the `refund.processed` webhook body's real shape. It
  needs a public tunnel and a Paystack dashboard change. The whitelist is written
  so that an unverified shape cannot leak — anything unrecognised is dropped —
  rather than assuming one.

---

## 2026-12-27 — partner stores, Stage 0: the split at payment time (`feat/store-split-payment`, PR 7 of 14)

**Closes the payment half of FI-093, and closes FI-378 and FI-379. Opens FI-381, FI-382 and FI-383. No migration (`payments.metadata` is already JSONB and `store_refund_recoveries` came with v54), no new dependency, no env var change, no app change, nothing touched on production. `partner_stores` stays off, and because a split is reachable only through a partner-store order, no order on production today can carry one.**

### What it does

A partner store's share of a card payment now leaves Paystack for the **store's own bank account**, as a transaction split against the subaccount PR 6 registered. Flash's side of the charge carries exactly three extra fields:

```
subaccount:          the store's ACTIVE code (StoreSubaccount.getActiveCode)
transaction_charge:  commission on the items + the delivery the customer paid, in CENTS
bearer:              'account'   (explicitly; never left to default)
```

`transaction_charge` is **what Flash keeps**, so the store receives `items − commission` and Flash receives `commission + delivery`. Everything is integer cents (`subtotal`, `delivery_fee`, `premium_discount_applied` and `total` are NUMERIC, which node-postgres hands back as **strings**). Commission is `Math.round(itemsC × rate)` — half-up on the cent, and the only rounding anywhere in the calculation.

### Proven against the real Paystack TEST API before any of it was written

Numbers in the design record §7.2. Seven more test charges and four refunds on the founder's `sk_test_` key (never printed, logged or committed; no live call, the live key never read). The founder checked them independently and confirmed them.

The finding that shaped the code: **if Flash's cut is even one cent below the Paystack fee, Paystack silently overrides `bearer` to `'subaccount'` and the store pays the whole fee.** Measured on a R190.00 charge against a R7.49 fee: a cut of R7.48 came back `bearer: subaccount` with the store short the full R7.49; R7.49 came back `bearer: account` with the store exact. `transaction_charge: 0` flips it the same way. So the split is refused unless Flash's cut clears the fee — and the floor uses the **international** rate (`ceil((0.031 × totalC + 100) × 1.15)`, founder's decision), because a foreign card pays 3.1% and Flash cannot know which card will pay until after the charge.

Two more that mattered: the split is **not sticky** to a saved card (the same authorization charged without the fields returned `fees_split: null` — Flash would have kept the store's share), and Paystack **never discloses which party a refund comes back from**.

### Seven guards, all refusing *before* the charge

No partner-store payment is ever sent without a split, and never with a wrong one. Any of these refuses: no active subaccount, no commission rate, a non-finite amount, `total ≠ items + delivery − premium`, `transaction_charge` outside `0 < charge < total` (strict, so a 100% store promotion leaving the store R0.00 is refused — FI-383), a cut below the international fee floor, or a store share that is not exactly `items − commission`. The customer sees plain words and **nothing is charged**; the founder gets an instant `split_refused` alert carrying the order number, the reason code and an admin link, and no personal data.

Under today's pricing no real order can reach the fee floor — the delivery floor is R65 (R48.75 with Premium) and always exceeds the fee. The guard exists for a future pricing change, and a unit test pins a basket that clears the local fee and is refused against the international one.

### After the payment, a check that cannot refuse anything

The money is already moved by then, so the check only observes. `verify` is compared field by field with what was sent (`Number()` on everything, since Paystack returns the amounts as numbers and echoes `params.*` as strings) — Flash's cut, the store's share, `bearer`, and the subaccount code against every code this store has ever had. A mismatch flags the order and raises an instant `split_mismatch` alert; the payment still completes. The commission is frozen onto the order at **payment** now, write-once with `COALESCE`, so a later rate change cannot rewrite what the customer already paid.

### Privacy

The verify payload — and so the `charge.success` webhook body — carries the store's **full bank account number**, its `business_name` and its `settlement_bank`. Only `fees_split` and `subaccount.subaccount_code` are lifted out; the payload is never logged, stored, sent to Sentry or put in an alert. `payments.metadata` holds cents and the subaccount code, nothing else, and no customer, store-portal or driver response returns a `payments` row (checked by reading every route, then proven behaviourally). One pre-existing leak is recorded rather than hidden: `payment_refunds.provider_response` already stores the whole refund response, which carries a Paystack dashboard user's email — **FI-382**, deferred by the founder to its own PR straight after this one.

### Refunds

The founder's decision is to **plan for the worst case**: assume every refund on a partner order comes out of Flash's balance. The customer is refunded in full and at once, and the store's part is written to `store_refund_recoveries` as **`owed`** — record only, never auto-deducted (decision 8). An admin marks it `recovered` or `written_off`. Paystack's written answers on the pre-payout rule are due by 8 January; the design is deliberately arranged so those answers change only what an admin does, never a code path.

And because Paystack enforces no ceiling of its own — it accepted a second partial refund on the same transaction, and R150.00 against a R190.00 charge where Flash's whole share was R92.51 — **Flash now enforces its own**: the cumulative refunded amount per payment is summed under a `SELECT … FOR UPDATE` on the payment row and anything exceeding what the customer actually paid is refused.

### Files

- **New** `backend/src/services/storeSplitService.js` — the arithmetic, the seven refusals, the metadata, the after-payment comparison.
- **New** `backend/src/services/storeRefundRecovery.js` — the `owed` record and the store's part of a refund.
- `paystackService.js` — the split on the hosted-checkout body and on `chargeAuthorization`; `fetchTransactionStatus` returns `feesSplit` and `subaccountCode` only.
- `paymentController.js` — the refusal response and alert; the split computed **under the same row lock** as the saved-card charge.
- `orderChargeService.js` — records the split, freezes the commission, runs the after-payment check, alerts after COMMIT.
- `refundService.js` — the race-safe refund ceiling and the recovery record, in the same transaction.
- `orderController.js` — the pre-pickup cancellation passes `storeKeeps` so the store's 10% is not double-counted.
- `webhookController.js`, `paymentReconciliationJob.js` — carry the two fields through.
- `alertService.js` — `split_refused`, `split_mismatch` (INSTANT, email).
- `StoreSubaccount.js` — `allCodesForStore`, for the after-payment check.
- Docs: design record §7.2 + §5 + §8, `KILL_SWITCHES.md`, `FOUND_ISSUES.md`.

### Verification

Real numbers, run locally, in the PR body. Four new test files; the integration suite runs against the local Docker Postgres, never production.

### Second round — the founder's review (2026-12-28)

Four findings, all real, all now fixed and each proved against the **real local
Postgres** rather than a mock, because the first one is entirely about what
Postgres does to a transaction after a failed statement — something a stubbed
query layer has no opinion about. The test forces a genuine failure with a
`BEFORE INSERT` trigger that raises.

- **FI-384 (High).** `recordOwed` ran inside the refund transaction with a
  swallowed `.catch`. Postgres aborts the whole transaction on any failed
  statement, and the `.catch` hid only the JavaScript error — so COMMIT became a
  **silent ROLLBACK**, losing the `payment_refunds` row while the refund was
  still sent to Paystack. Money out, no record, the refund ceiling blind to it,
  a second refund possible. Now in a `SAVEPOINT`, with an instant
  `recovery_record_failed` alert after the commit.
- **FI-385 (High).** `chargeSavedCard` released the pg client in both `catch`
  and `finally`. pg throws out of `finally`, which replaced the return: the
  customer got a **500** instead of the 409 and the plain-words message PR 7
  exists to give them. Released once now, by `finally`.
- **FI-386 (Medium).** `adminRefund` recorded nothing owed — the one refund path
  a human starts deliberately. Added, savepointed. The cause comes from
  `isFull`, never from the admin's typed reason.
- **FI-387 (Medium).** A stray charge on a partner order **is** split by
  Paystack, but the stray payment row carried no split and `refundStrayPayment`
  recorded nothing. Both fixed.
- **FI-388 (Low), found while fixing the above.** A failed subaccount-code
  lookup made `checkAppliedSplit` report a healthy payment as paid to the wrong
  store. `codesKnown` now distinguishes unknown from wrong.

**The sweep the founder asked for.** Every `.catch()` in `src/` was checked for
optional work swallowing a query error inside a money transaction. **FI-384 is
the only instance.** Every other swallowed catch either runs after its own
COMMIT (`submitToPaystack`, the post-commit alerts, the notification and payout
paths) or does not use the transaction's client at all (emails, alerts and
`allCodesForStore` all run on separate pool connections), so none of them can
abort a money transaction. No `.catch` is chained onto a `client.query` anywhere
except on `ROLLBACK`, where it is correct.

**One judgment call beyond the four**, stated because it was not asked for:
`recordOwed` now takes the store's share from what Paystack **observed** rather
than from what Flash expected. The two agree on every healthy payment; when they
disagree only the observed figure is real, so a charge Paystack did **not**
split now records nothing owed. Inventing a debt for a store that was never paid
is the one error that harms the store, and that direction is the one worth
being careful about.

### Third round — the sweep looked for `.catch()` only (2026-12-28)

The founder found a sixth instance of the same bug class in the `try/catch`
form, which round 2's sweep had not looked for.

**FI-389.** `describeSplit` wrapped `splitForOrder(client, order)` in a
`try/catch`, and that call runs real queries on the **charge transaction's own
client** -- `storeOwnership` and `resolveCommissionRate` both use the runner
they are given. A statement timeout or a connection blip aborts the whole
transaction, and catching the JavaScript error does nothing about that. The
recompute now runs inside a `SAVEPOINT`: a refusal is still recorded as
`cannot_recompute:<code>`, any other error becomes `cannot_recompute:db_error`,
and **the payment always commits**, with the alert after it.

**What was actually wrong, measured rather than reasoned about.** A probe
against the real database settled the mechanism, because the two shapes behave
differently and only one of them loses money:

| Shape | What Postgres does |
|---|---|
| A swallowed abort with **COMMIT as the very next statement** (FI-384) | `COMMIT` returns the command tag **`ROLLBACK`** and **throws nothing**. The rows are gone and the code carries on. This is why FI-384 lost the refund row. |
| A swallowed abort with **another query before the COMMIT** (FI-389) | that query throws **`25P02` "current transaction is aborted"**. |
| Either shape inside a **`SAVEPOINT`** | `ROLLBACK TO SAVEPOINT` restores the transaction and the `COMMIT` really commits. |

So FI-389 did **not** silently lose a payment the way FI-384 did: the paid
`UPDATE` threw, `applyOrderCharge` threw, and the money was taken with the
charge left to a webhook retry or the reconciliation job. Real and worth
fixing -- a successful charge should not depend on a retry -- but a retry
rather than a silent loss, and the earlier claim that it would commit silently
does not hold. The savepoint makes the payment commit on the first attempt.

**The sweep, redone for `try/catch`.** Every catch in `src/` that neither rolls
back nor rethrows was checked, in every file that opens a transaction: 166 of
them, of which 8 had a query on a client somewhere in the try block. Six turned
out to be **outer handler catches** -- the transaction inside them has its own
`try/catch/finally` with a `ROLLBACK`, so by the time the outer catch runs the
transaction is already closed. That leaves two:

- **FI-389**, PR 7's own, fixed here.
- **FI-390**, pre-existing and **left open**: `orderStateMachineService` wraps
  `computeStoreCommission(client, …)` the same way, with a comment saying
  *"Never block a completion on this"* -- which is exactly what it fails to do
  when the failure is a database failure, because the `UPDATE orders` after it
  throws `25P02`. Not a silent loss (the caller rolls back), but the intent is
  defeated. It is the order state machine, not PR 7's code, so it is recorded
  rather than fixed on the spot. Same one-line fix: a savepoint.

### Still open

PR 7 does **not** switch anything on. `partner_stores` stays off, and **turning it on** is still gated on **FI-326** — the store agreement's recovery clause — because a store cannot be asked to repay a refund it never agreed to repay. **Merging is not gated on it** (founder, 2026-12-28): with the switch off, no partner-store order can exist, so none of this code can run on production.

---

## 2026-12-27 — partner stores, Stage 0: "Get paid" — the store subaccount (`feat/store-get-paid`, PR 6 of 14)

**Closes the subaccount half of FI-093 and closes FI-380 (found while building it). Opens FI-375, FI-376, FI-377, FI-378 and FI-379 — FI-376 is a blocker on ever switching `driver_payouts` on. Retires the transfer-recipient page. No migration (v54 already has the table), no new dependency, no env var change, no customer- or driver-app change, nothing touched on production. Nothing in this PR moves money.** `partner_stores` stays off, and in this PR it is a **route guard**, so no real shop can reach any of it.

### The rule this exists to satisfy

**Flash never receives, holds or pays out a partner store's money.** A store's share of a card payment settles **straight into the store's own bank account**, from Paystack, as a **transaction split against a per-store subaccount**. Flash receives only its commission and the delivery fee. This PR registers the subaccount; PR 7 routes the payment.

That is why the page it replaces had to go. A **transfer recipient** is somewhere Flash *sends its own money from its own balance* — the exact shape Stage 0 forbids for a store. It was built in Phase 2a, was never reachable (no nav entry, no route), and is now deleted.

### Proven against the real Paystack TEST API first (full numbers in the design record §7.1)

Nothing was designed from the documentation, because the documentation is wrong about the central question. With the founder's `sk_test_` key in `backend/.env.test` (git-ignored, never printed, logged or committed; the live key was never read and no live call was made):

- **`percentage_charge` is what the MAIN account keeps** — docs-v2 says the opposite. R100.00 at 10% → store **R90.00**, Flash **R5.51**, Paystack **R4.49**.
- **`transaction_charge` completely overrides it.** On Flash's real shape — R190.00, being R100 items + R90 delivery — `transaction_charge: 10000` → Paystack R7.49, Flash **R92.51**, store **exactly R90.00**. So PR 7's flat cut works and the `/split` fallback is not needed.
- **`bearer: 'account'`** puts the Paystack fee on Flash (and is the default). The fee is inc-VAT: 2.9% + R1 × 1.15.
- **ZA subaccounts are never name-verified** (`is_verified: false`, `account_name: null`), `/bank/resolve` does not support ZAR, and `/bank/validate` is the paid call the founder declined. **Nothing can check that an account number belongs to the shop that typed it.**
- **Paystack does not dedupe bank accounts** — the same number created a second subaccount. One-per-store is v54's partial unique index, not Paystack's doing.

The founder checked these numbers independently and confirmed them before the build started.

### FI-380 — one underscore, every bank screen in Flash

`paystackService.getBankList()` asked Paystack for `country=south_africa`. Paystack answers **HTTP 200 with an empty list** for that spelling, and **33 South African banks** for `country=south%20africa`. So the store payout page and the driver bank screen have *always* shown an empty dropdown. The Phase 2a record blamed "production's `sk_test_` key" and `roleNav.js` repeated it: **both claims were false** — production's key is **live** (the founder's R400 charge-and-refund of 23 December proves it), and a 200-with-no-rows is not a 502. Both notes are corrected in this PR, at the call site and in the two documents.

`GET /api/store-payout/banks` now treats **an empty list as a 502**, not a success, so an empty dropdown can never again be presented as a working screen.

### How it is gated — the founder's gate A + C

Production's Paystack key is live. Without a guard, a real shop owner could register a real bank account as a **live** Paystack subaccount months before Flash is ready. So:

- **A — the whole `/api/store-payout` router is behind `requireFeature('partner_stores')`**, the read included, failing closed. This is the **one deliberate exception** to the rule that `partner_stores` guards no route, and it is written up in `KILL_SWITCHES.md`.
- **C — the "Get paid" nav entry does not exist** until `GET /api/status/features` says the switch is on. UX only; the router is the boundary.

### What a shop owner sees

Owner-only (`authenticateStore → requireOwnStore → requireStorePasswordCurrent → requireStoreRole('owner')`, the store from the token), `requireFeature('store_portal_writes')` and `storeWriteLimiter` on the write, a `store_actions` row carrying `{ bank_code, account_last4 }` and nothing else, and the existing change-of-destination email.

> Customers pay by card in the Flash app. Your share of every order is paid **straight into your own bank account** by Paystack, our payment provider. Flash never holds your money.

and, whenever the form is open, in red:

> **Check the number carefully.** We cannot check it against your bank, so please read it back once more. If it is wrong, your money could go to someone else's account and Flash cannot get it back.

The warning is blunt on purpose: there is no name check in this market, and the password step, the read-back and the confirmation email are the whole of the protection. A saved account is shown as `Absa Bank Limited, South Africa ••••7890` — the last four digits, never the full number and never the subaccount code.

### The two money-safety behaviours the founder added

- **Changing bank deactivates the old subaccount at Paystack** (`PUT /subaccount/:code {active:false}`), after the database commit, so the superseded account can never receive a split. The superseded row is **kept**.
- **Orphans are cleaned up at once.** If Paystack creates the subaccount but Flash's write fails — including a double-submit losing the race to v54's global unique index — the new subaccount is deactivated immediately and **only its code is logged**. Tested on the real database.

### What was deleted, and what was deliberately kept

**Deleted:** `storeBankingRoutes.js`, `storeBankingController.js`, `tests/unit/storeBankingController.test.js`, and the `/api/store-banking` mount. No `storeBanking` reference remains in `src/` or `tests/`.

**Kept, untouched:** the `store_transfer_recipients` table **and every row** (which account a store's money went to must stay answerable), `StoreTransferRecipient.js`, the settlement tables, and `paystackService`'s three transfer functions — **drivers** are paid that way.

### The driver side, locked rather than opened

`getBankList` is fixed for everyone, so the driver bank dropdown would have started working. Tracing that path end to end: **`POST /api/drivers/bank/save` creates a real Paystack transfer recipient on the live key**, and neither it nor `/bank/verify` was gated. Both now carry `requireFeature('driver_payouts')`, which is **off in production** — so nothing changes for drivers, and nothing can be written while **FI-376** stands: `transfer_recipients` stores the driver's **full** account number, where the store side keeps only the last four. Production has **0 rows** today, which is what makes it cheap to fix now.

### No-leak proof

The full account number and the password must never reach logs, Sentry, the error handler, an audit row or an email. Proven, not assumed: pino-http's serializer is handed a wrapper with **no `body`** and `authorization` already redacted (asserted through a **real** express + pino-http request, not a hand-made object — the first draft of that test was wrong and the file says so); `errorHandler` sends Sentry only `{url, method, headers}` with `sendDefaultPii: false` and a recursive scrub; and express-validator's `errors.array()`, which **carries the submitted value**, is stripped in the controller.

### Verification

- **Backend, before (`origin/main` cf28479):** 174 suites / 2915 tests. **After: 176 suites / 2967 tests, 0 failed** (664.2 s, `--runInBand`). Net +2 suites: three added, one deleted with the page it tested.
- **Portal, before:** 13 files / 177 tests. **After: 14 files / 194 tests, 0 failed** (`PayoutPage.test.jsx`, 17 tests, 19.5 s).
- New backend tests: `storePayoutController.test.js` **27/27**, `storePayoutNoLeak.test.js` **8/8**, `storePayout.test.js` (integration, real local Postgres) **20/20**, `featureSwitchGuards.test.js` **103/103** — which now proves `/api/store-payout` (read, `/banks` and write) is refused by `partner_stores`, both driver bank routes by `driver_payouts`, and the payout write additionally by `store_portal_writes` while the read is not.
- The integration test proves, against the real database: the gate refuses all three routes and **nothing reaches Paystack**; a `store_manager` and a `sales_staff` are refused; a wrong password creates nothing; the full account number is in **no** row, audit row, email or response; a change deactivates the old code at Paystack and keeps the superseded row; v54's partial unique index refuses a second active row; and the orphan path deactivates and changes nothing.

### Open, and deliberately not in this PR

- **FI-376 (High): `transfer_recipients` stores the driver's full account number — a blocker for switching `driver_payouts` on.**
- FI-377: `/bank/verify` calls an endpoint that cannot work in ZA.
- FI-378: `fees_split.integration` can come back as a string; PR 7 must `Number()` it.
- FI-379: PR 7 must use `transaction_charge` = 10% of items + the whole delivery fee, `bearer: 'account'`, and **refuse to charge rather than fall back**.
- FI-375: replaced shop logos and cover photos stay in Cloudinary.
- §7 items **5 (refunds on a split)** and **6 (settlement timing)** are still unproven and remain **PR 7's gate** — which is also why the portal promises nothing about when money arrives.
- The 13 test-domain probe subaccounts are left alone, at the founder's instruction.

---

## 2026-12-27 — partner stores, Stage 0: the shop's own profile (`feat/store-shop-profile`, PR 5 of 14)

**Closes FI-321. Opens FI-373 and FI-374, both recorded rather than built, at the founder's instruction. No migration, no schema change, no dependency, no env var, no customer- or driver-app change, nothing touched on production.** `partner_stores` stays off, so no real shop sees any of this yet. Every column this writes (`address`, `lat`, `lng`, `logo_url`, `banner_url`, `description`) already exists in `stores` on production — checked against the live column list before planning, which is why there is no v55.

### What it does

A shop owner can now set, from the portal, the two things only they know: **where their shop is**, and **what it looks like to a customer**. Before this, logo, banner, description, address and coordinates were editable *only* by a Flash admin typing them into the admin panel, and sign-up asked for no location at all — which is what made FI-094's fix (PR 2) depend on an admin doing data entry for every new store.

**1. `/api/store-profile` — Owner-only, four writes and one read.**

| Route | What it does |
|---|---|
| `GET /` | The profile, plus `is_flash_owned` and `location_set` — the two flags the portal needs to decide what to show. **Not** behind the kill switch: an owner must still be able to see where their shop is during maintenance |
| `PATCH /` | Address and/or description. An absent key means "leave it alone", the contract `storeInventoryController.updateProduct` already uses, so a form that renders one field can never blank the other |
| `PUT /location` | The pickup pin. PUT, not PATCH: a pin is replaced whole, never partly |
| `PATCH /logo`, `PATCH /cover` | One image each, through the existing `withOneImage` → `detectRealMimeType` → `s3Service.uploadPublicFile` path. `cover` writes `banner_url`, which keeps its v40 name |

The chain is `authenticateStore → requireOwnStore → requireStorePasswordCurrent → requireStoreRole('owner')`, in that order, copied from `storeInventoryRoutes.js`: **the store comes from the login token, never from the request**, so tenant isolation does not depend on anything a caller can send. Owner-only matches the portal's existing rule that store settings belong to the Owner (`utils/roleNav.js`). Every write carries `requireFeature('store_portal_writes')` and `storeWriteLimiter`, writes a `store_actions` row, and calls `clearCache('cache:*/stores*')` — which is the invalidation `storefrontRoutes.js` asked for in a comment ("add `clearCache()` there if/when one is built"); this is the endpoint it was waiting for.

**2. The pin is validated three ways, server-side, with nothing new written.** Since FI-094 the pin *is* the pickup point: it decides the delivery fee, where the driver is sent, and which drivers auto-match offers the order to. So `updateLocation` reuses what already exists rather than inventing checks — `isValidCoordinate` (`utils/helpers.js`) for the coordinates, a 100 m accuracy ceiling, and `isWithinNelsonMandelaBay` (`utils/geoBoundary.js`) for the service area, refused with the same `OUTSIDE_SERVICE_AREA_MESSAGE` every order and driver refusal uses. The only addition to `geoBoundary.js` is one entry in the frozen `REFUSAL_KINDS` (`STORE_PIN`), so a shop in a suburb the polygon still misses is logged in the same rounded, id-free format as the other two.

Both coordinates together or neither, and **this endpoint never writes NULL** — so the blanking FI-371 describes for the admin panel cannot happen through the portal at all.

**3. Flash's own shop's pin is locked server-side** (the founder's decision, 2026-12-27). `PUT /location` refuses any store with `is_flash_owned = true` with **403 `STORE_PIN_LOCKED`** — *"This is Flash's own shop. Its location can only be changed by Flash."* — checked **before** anything is validated, so a locked shop gets the same answer whatever it sent, **and re-checked inside the `UPDATE` itself** (`WHERE id = $1 AND is_flash_owned = false`), so the lock holds even if the flag changed between the read and the write. Flash Closet's coordinates are seeded and every Flash Closet order's pickup point is read from them; one mistake there would send every driver to the wrong place at once. Its address, logo, cover and description stay editable, because none of them decides where a driver goes. The admin panel is unchanged.

**4. The portal's "My shop" page, written for someone who is not technical.** One thing per screen, plain words, and an error that says what to do next.

- **Step 1 — "Where is your shop?"** *"Drivers come here to collect your orders. Please set this from inside your shop, so the pin lands on the right building."* The address is a plain field; the pin is one button, **"Use my shop's location"**, which takes the browser's own position. No map library, so **no new dependency** — the owner stands in their shop and taps once, which is both easier than dragging a pin and usually more accurate.
- **The founder's addition:** once a fix arrives, the page shows how accurate it is (*"Pin set — accurate to about 12 m."*) and asks *"Is this where drivers should collect?"* beside a **"Check on Google Maps"** link — a plain `https://www.google.com/maps?q=<lat>,<lng>` in a new tab (`target="_blank" rel="noopener noreferrer"`). No API key, no script, no tiles; **the portal itself fetches nothing from Google.** It lets the owner see the pin on a real map before tapping **"Yes, that's my shop"**. The same link appears next to an already-set pin.
- Before a pin exists: *"Not set yet — Flash can't send a driver to collect until your shop's location is set."*
- Every refusal is explained, in the browser and from the backend: blocked permission, no fix, a fix that is too rough (shown in km), outside the service area (the backend's own sentence plus *"If your shop really is in Nelson Mandela Bay, please contact Flash support."*), and bad coordinates.
- **Flash's own shop** sees its pin read-only, with the Maps link and that one sentence, and **no button** — the UI matches the server rather than offering something that would always be refused.
- **Step 2 — "How your shop looks"**: logo, cover photo, a 500-character description with a live count, and a **"What customers will see"** preview of the card.
- `name` is **not editable anywhere here**: it is the public brand, it appears on every product, and the journey does not put it in step 1 or 2.

**5. Nothing personal is logged.** The audit row for a profile change names *which fields* changed, never their values. The location row carries the coordinates, because the pin is the shop's own trading location — the same kind of fact as `stores.address` — and PR 9's review screen will need to see what it was set to.

### Files changed

**Backend (new):** `src/controllers/storeProfileController.js`, `src/routes/storeProfileRoutes.js`.
**Backend (changed):** `src/server.js` (one require, one `app.use("/api/store-profile", …)`), `src/utils/geoBoundary.js` (one `REFUSAL_KINDS` entry).
**Portal (new):** `src/pages/ShopPage.jsx`.
**Portal (changed):** `src/services/api.js` (five wrappers), `src/utils/roleNav.js` (`{ path: '/shop', label: 'My shop' }`, owner only), `src/App.jsx` (the `/shop` route).
**Tests (new):** `backend/tests/unit/storeProfileController.test.js`, `backend/tests/integration/storeProfile.test.js`, `flash-store-portal/src/pages/ShopPage.test.jsx`.
**Tests (changed):** `backend/tests/unit/featureSwitchGuards.test.js` — the four new guarded writes added to `GUARDED`, and `GET /api/store-profile` added to the never-blocked list.
**Docs:** `FOUND_ISSUES.md` (FI-321 fixed; FI-373 and FI-374 recorded; the PR→FI map), `KILL_SWITCHES.md` (the `store_portal_writes` row now names the shop profile and says the read is never refused), the Stage 0 design record (§8 PR 5 → Built).

### Verification — real numbers

| Suite | Before (`origin/main` `4246347`) | After |
|---|---|---|
| Backend, full (`npx jest --runInBand`) | **172 suites / 2841 tests passed**, 571.1 s | **174 suites / 2915 tests passed, 0 failed**, 568.1 s |
| Store portal (`npx vitest run`) | **12 files / 163 tests passed**, 231.7 s | **13 files / 177 tests passed, 0 failed**, 312.7 s |

The "before" backend figure was measured on PR #178's branch tip (`dc8e06c`); `git diff origin/main dc8e06c -- backend flash-store-portal` is **empty**, so that tree is `main`'s tree exactly.

**What the new tests prove.** `storeProfileController.test.js` (33 tests, mocked pool): the lock answers 403 before validation and again on a zero-row UPDATE; every malformed pin (none, one coordinate, nulls, empty strings, text, out of bounds) is `BAD_PIN` with no write; a 1.24 km fix is `PIN_TOO_ROUGH`; Johannesburg is `OUTSIDE_SERVICE_AREA`; a good pin is stored as numbers, audited and cache-cleared; an absent key never blanks the other field; a photo whose real bytes are not JPG/PNG never reaches the uploader; an upload that cannot be attached — and one whose write then fails — is deleted again, and a failed clean-up does not become a second error for the owner.

`storeProfile.test.js` (32 tests, **real local Postgres, real Express app over HTTP, real signed store tokens, real auth chain, real magic-byte check — `fileSignature` deliberately not mocked**): a `store_manager` and a `sales_staff` can neither read nor write and the shop is untouched afterwards; no token is 401; a partner owner sets and then moves their pin; **every refusal leaves the stored pin byte-for-byte unchanged and never NULL**; **Flash Closet's pin is refused 403 `STORE_PIN_LOCKED` and its row is unchanged in the database, with no audit row** — while its address, description and logo still save (the founder's required test); a body `store_id` is ignored, so one shop moves its own pin and not the one it named; and, end to end through `Order.create` with `partner_stores` flipped on and back off, **the pin an owner sets here is the pickup point the next order is stamped with** (the FI-094 chain, proven rather than assumed).

`ShopPage.test.jsx` (14 tests): the no-pin warning; one tap → accuracy → the confirm step with a Maps link whose `href`, `target` and `rel` are asserted → **nothing is sent until the owner confirms**; a too-rough fix explained in km with no confirm step to accept by mistake; a blocked browser and a failed fix each explained; the backend's service-area refusal shown in its own words plus how to get help; Flash's own shop read-only with no button but an editable description and pictures; the logo sent as `FormData`'s `image` field; a refused photo reported; and a 403 shown as plain words rather than a broken form.

**One test bug found and fixed by the full-suite run.** Run alone, `storeProfile.test.js` passed 32/32; run inside the full suite it failed one audit assertion. The cause was the test, not the code: `afterWrite` deliberately does **not** await `StoreAction.log` — the same fire-and-forget the inventory and Feed controllers use, so an audit write never delays or fails an owner's request — so the row lands a moment after the 200. The audit assertions now wait for it, which is what the behaviour actually promises: eventually, not synchronously.

**What I could not verify.** Nothing here was run against production, and the switch is off, so no real shop has used this page. The browser-geolocation path is proven against a faked `navigator.geolocation` in jsdom, not a real phone — the accuracy figures a real device reports in a Gqeberha shop are unknown until the founder tries it, and the 100 m ceiling is a judgement call that may need revisiting then. `clearCache` was exercised with no Redis configured locally, so the Redis `keys`/`del` path itself is unproven here (it is the same call the inventory controller already makes in production).

### Open after this PR

- **FI-373 (Low, decision)** — a drag-a-pin map. Recorded at the founder's instruction rather than built: it needs a tile provider and a key (Leaflet + OSM, or Google Maps JS), which is a dependency, a cost and a third-party script in the portal — its own decision, not something to slip in here.
- **FI-374 (Medium, PR 9/10)** — an approved store can move its pin with nobody told. It is audited but raises no alert and the admin review screen does not show it. The founder asked for the alert (no personal data) and the admin surface to land with PR 9/10's review screen, which is what acts on them.
- **FI-371 stays open.** An admin setting coordinates by hand is still the only way a store gets its first location while `partner_stores` is off, so the admin field has to stay writable.

---

## 2026-12-27 — partner stores, Stage 0: card-only, and the switch becomes real (`feat/partner-stores-card-only`, PR 4 of 14)

**Closes FI-312 and FI-372. No migration, no schema change, no dependency, no env var, no app code, nothing touched on production.** `partner_stores` stays seeded off; `cash_orders` is untouched. v54 was applied and verified on production earlier the same day (step E, 2026-12-27 14:33 SAST; production schema = AFTER `0dcf30ea…`, 76 tables), so this code ships against a database that already has `stores.is_flash_owned` and the switch row.

### What it does

**1. Partner stores are card-only, on both paths (FI-312).** `cash_to_collect` is the WHOLE order total, item money included, so a cash order hands the driver a partner store's takings to carry on its behalf — Flash holding a store's money, the one thing Stage 0 forbids outright.

- `controllers/paymentController.cashOnDelivery` answers **409 `STORE_CARD_ONLY`** before anything about the order changes, in the same place and the same shape as the existing coming-soon check. Message, founder-approved 2026-12-27: *"This shop takes card payments only. Nothing has been charged — please pay by card."*
- `models/Payment.cashOnDelivery` throws `CardOnlyError` inside its own transaction, on the same client as the UPDATE it guards, so no future caller can write cash onto a partner order by coming in another way. The controller's `catch` maps that error to the **same 409**, never a bare 500.
- **Two independent questions, per the founder's review:** is `orders.store_id` a partner store, *and* is **any** item's store one (`order_items` → `flash_inventory` → `stores`). Today an order can only ever carry one store — `models/Order.js` refuses a basket from more than one (`inventoryStoreIds.size > 1`), derives `store_id` from the same locked reads the items come from, and is the only path that writes `order_items` (`Return.js` writes a return order with no items and `payment_method='store_account'`). So the second question can never find a store the first does not; it is there so Stage 1's multi-store cart cannot quietly reopen FI-312, and because `store_id` is the only answer left if a product row is later deleted.
- The read is **scoped to the caller's own order**, so it cannot be used to probe whose shop someone else's order id belongs to.
- **Deliberately unconditional on the switch.** With `partner_stores` off a partner item cannot reach an order at all, so making this conditional could only ever open a hole, never close one.

**2. `partner_stores` filters four customer-facing reads, not three (FI-372 + the founder's review).** The plan said three and claimed "nowhere else"; the founder asked for that to be proven rather than assumed, and the proof found a fourth: `models/Feed.js` carries its own copy of the "store is live" condition, and the `feed` switch is **ON in production**, so a partner store's posts and the product cards tagged on them would have reached customers while the partner side was still off.

| Customer-facing read | Verdict |
|---|---|
| `models/Inventory.js` — `getProducts`, `getProduct` (`/api/inventory`, the highest-traffic read in the app) | **Gets the filter** |
| `models/Store.js` — `listActive`, `findPublicById` (`/api/stores`) | **Gets the filter** |
| `models/Order.js` — the locked item read in `create` (checkout) | **Gets the filter.** A hidden product is also a refused order — the pairing H4 established |
| `models/Feed.js` — `POST_IS_VISIBLE` (`getFeed`, `visiblePost`, `reportComment`, `blockCommentAuthor`) | **Gets the filter** — the one the plan missed |
| `models/Feed.js` — `taggedProducts` | **Covered transitively**: only `getFeed` calls it, with post ids the filter has already decided, and the join is scoped to the post's own store |
| `models/StoreFeedPost.js` | **No** — store portal, every query scoped to `req.storeId` from the login token |
| `controllers/storeInventoryController.js` | **No** — store portal; it owns its own store-scoped queries and never imports `Inventory` (its own comment says so) |
| `adminPanel.js`, `adminFeedModeration.js`, `models/DigestStats.js`, `models/Admin.js` | **No** — admin reads. An admin must see everything, including a store that is not live |
| `models/Boost.js` (product read), the `store_promotions` read in `Order.create` | **No** — admin-only (`requireRole('admin')`); the promotion read is global and about price, not visibility |
| `models/Order.js` order-items join, `models/Return.js` | **No** — reads of an order already placed. Hiding its items would break tracking and returns |
| `models/Trends.js` | **No** — reads only `browsing_events` and `order_items`/`orders`; it never touches a live product or store row |
| `utils/productCatalog.js` | **No** — pure formatting, no SQL |
| `models/Store.js` — `findById`, `getDefaultStoreId`, `listByStatus`, `listAll`; `storeBankingController`, `middleware/auth`, `emailService` | **No** — internal, admin or store-login reads, none customer-facing |

**3. The store portal and the admin panel are untouched** (the founder's condition 3), which is why a partner store always sees its own products and an admin always sees everything. Both are pinned by tests.

### How it is built

One new service, `services/partnerStores.js`, is the only place that knows the rules. `stores.is_flash_owned` is **never read as a bare column**: `isFlashOwnedSql()` reads the row as JSON (`to_jsonb(s) ->> 'is_flash_owned'`), the same trick `inventorySchema.comingSoonSql` uses for v49, so every query is valid whether or not v54 is applied — no cache, no retry, no deploy-order hazard. **An unknown value means FLASH-OWNED**, the opposite of `coming_soon`'s default, because before v54 no partner store can exist and the opposite default would empty the whole catalog and stop every checkout if v54 were rolled back. **The cost of that default is written down** in the design record §3 and `KILL_SWITCHES.md`, at the founder's instruction: a v54 rollback while a partner store was approved would make its orders cash-payable again (impossible today, and PR 7's split builder independently requires an *active* subaccount).

**No extra database round trip per request** (the founder's condition 4, checked before building): `featureIsOn` → `featureSwitches.isEnabled` → `ensureFresh()`, which returns immediately while `now() - checkedAt < CACHE_MS` (15 s) and de-duplicates concurrent refreshes through `inflight`. One `SELECT key, enabled FROM feature_switches` per 15 s per process, shared by every key and every caller. The filter is nevertheless **always resolved before a transaction opens** and passed in — the one call in 15 s that does read would need a second pool connection, and asking for one while a transaction holds one can exhaust a 30-connection pool under load. That is why `Order.create`, `Feed.toggleLike` and `Feed.addComment` resolve it above their `transaction(...)` call.

### Files changed

**New:** `backend/src/services/partnerStores.js`; `backend/tests/unit/partnerStoresCardOnly.test.js`; `backend/tests/integration/partnerStoreVisibility.test.js`.

**Backend source (7):** `services/featureSwitches.js` (`partner_stores` into `KEYS`, `MESSAGES`, `FAIL_CLOSED` — all of FI-372); `models/Inventory.js`, `models/Store.js`, `models/Order.js`, `models/Feed.js` (the filter, ANDed into the existing clause); `models/Payment.js` (the model-side cash guard); `controllers/paymentController.js` (the 409 and the error mapping).

**Tests (14):** the two new files; `featureSwitches.test.js` (the exact `FAIL_CLOSED` and `MESSAGES` assertions); `featureSwitchGuards.test.js` (the mocked switch rows, plus a note on why `partner_stores` is deliberately absent from `GUARDED` — it guards no route); `storeModel.test.js` (finds the stores query by what it selects rather than by call position, now that the switch read precedes it, plus two new assertions); and ten integration files whose store fixtures now say `is_flash_owned = true`, because v54's seed matches only Flash Closet's real production id, so a store a test creates is a partner store by default: `capDropStock`, `comingSoonProducts`, `unpaidStockHold`, `preTestflightFixes`, `storePickupLocation`, `storeProductVisibility`, `storeNewOrderAlert`, `storeAlertConcurrency`, `feedPhase1`, `feedModeration`.

**Docs:** `KILL_SWITCHES.md`, `FOUND_ISSUES.md`, the Stage 0 design record.

### Verification — real numbers

- **Full backend suite, before (main `e2c59d2`): 170 suites / 2809 tests passed, 548.8 s.**
- **Full backend suite, after: 172 suites / 2841 tests passed, 0 failed, 571.1 s.** Run on the local Docker Postgres with v54 applied.
- `tests/integration/partnerStoreVisibility.test.js`: **18 tests passed** against a real database. Two stores identical in every respect but the flag, each with a product and a Feed post with a tagged product card.
- `tests/unit/partnerStoresCardOnly.test.js`: **12 tests passed.**
- The ten fixture-corrected integration files: **128 tests passed** together.
- **The Feed filter was proven load-bearing, not decorative:** with that one filter reverted and nothing else changed, the Feed test fails; restored, it passes. That is the founder's finding confirmed by experiment rather than by argument.
- **An intermediate full run caught a real break** this PR had caused — `storeModel.test.js` asserted the stores query was `pool.query.mock.calls[0]`, which the switch read now precedes. Fixed by finding the call by what it selects from; the first full run was 171/1 failed before that.
- FI-372 is proven through the **real admin mechanism**: the integration test flips the switch with `featureSwitches.setSwitch('partner_stores', …)` — the exact call the panel's "Switch on"/"Switch off" makes, the one that used to throw `Unknown feature switch` — and asserts the `feature_switch_changed` audit row.

### Honest limits

- **The cash refusal cannot be field-proven on production right now.** `cash_orders` is off, so every cash request already gets a 503 from `requireFeature` before reaching this check. It is proven in tests and locally; it is not proven against production traffic, and will not be until cash is switched on.
- **Nothing here has been seen on a real phone.** No app code changed, and the refusal is a server answer the existing app shows in its alert (`error`), but that has not been observed on a device.
- An approved partner store with the switch on would be orderable before PR 7 exists. The §1 gate (no partner store approved until PRs 2, 4 and 7 are live) is what prevents that, and PR 8 enforces it in code. PR 4 does not weaken it.

---

## 2026-12-27 — partner stores, Stage 0: migration v54, a file only (`feat/v54-partner-stores`, PR 3 of 14)

**A migration file, its rollback, its tests and the documentation. No code reads any of it** — that is PR 4. Not applied to production: the founder applies it through `PROD_MIGRATIONS.md` steps A–E after merge. Opens **FI-372**; closes nothing.

- **What v54 adds.** One column, three tables, one widened CHECK, two seeded rows — every statement additive.
  - `stores.is_flash_owned boolean NOT NULL DEFAULT false`, seeded `true` for the one Flash Closet row. This is the flag the design record chose over hard-coding `91fff27c…` through the cash guard, the split builder and the approval gate, and over deriving "is a partner" from "has a subaccount" (which would silently route Flash's own takings into a subaccount wrongly attached to Flash Closet). On PostgreSQL 11+ a `NOT NULL DEFAULT <constant>` add is catalog-only, so no 76-table rewrite and the `ACCESS EXCLUSIVE` lock is momentary.
  - `store_subaccounts` — the Paystack subaccount code per store, with bank code, bank name, **the last four digits only** and the account name. There is deliberately no column for a full account number. Two UNIQUE indexes carry its money invariants. `ON (store_id) WHERE is_active` makes "at most one active subaccount per store" a database fact: two concurrent bank changes cannot both commit and leave a later split picking whichever active row it read first. `ON (subaccount_code)` — **global, not partial**, on the founder's review — makes a code belong to exactly one store forever: a split is built from the code alone, so if a second store could claim a code, its sales would settle into the first store's bank account. A superseded row is kept, never deleted — "which account did this store's money settle to in March" has to stay answerable — and because it keeps its code, that index has to cover every row rather than only the active one.
  - `store_agreement_acceptances` — `UNIQUE (store_id, version)`. Recording a *version* rather than a boolean is what makes publishing a real `v1` correctly invalidate every `draft-0` acceptance and ask again.
  - `store_refund_recoveries` — what a store owes Flash back after a refund, partial refund, return or chargeback on a split payment. **It records; it deducts nothing.** On the founder's review it also carries a partial UNIQUE index on `paystack_refund_id WHERE paystack_refund_id IS NOT NULL`: Paystack retries a webhook until it is acknowledged, and a retry must not record the same refund as owed twice and double what the store is asked to pay back. The predicate keeps NULLs free, because the id is NULL until Paystack has actually issued the refund. It has no link to a wallet, a payout or a settlement table, because Flash never holds a store's money: the store's share settles straight to the store's own bank account, so a refund Flash pays becomes an amount *owed*.
  - `feature_switches_key_check` widened from 10 keys to 11 and `partner_stores` seeded **off**. A new switch key needs a migration because the CHECK lists the allowed keys (same as v50's `feed`).
- **FI-372, stated plainly.** The switch row now exists but `KEYS` in `services/featureSwitches.js` still lists ten keys, so the admin panel lists `partner_stores` and **cannot flip it** — "Switch off" answers `Unknown feature switch: partner_stores`. That is harmless (nothing reads the switch, and `refresh()` already ignores a row whose key the code does not know) and it is the direct consequence of the founder's instruction that no code reads v54 yet. PR 4 adds the key to `KEYS`, `MESSAGES` and `FAIL_CLOSED`.
- **Rule 9 is proved inside the same transaction.** Section 8 of the file checks, before it commits: RLS on and no `FORCE` for all three tables, zero policies, and `aclexplode()` over each ACL showing no `anon` or `authenticated` privileges — so the apply aborts rather than leaving an exposed table behind. It also re-checks that `stores` and `feature_switches` still have RLS after being altered.
- **Every guard is a schema fact, never data** (§4 step 1): v42's ledger, v43's RLS on it, v44's `feature_switches`, v53's `daily_job_runs`, the three tables it references, `orders.store_id` being `uuid`, and `stores.status`. An unexpected shape **raises**; nothing is silently skipped. The `is_flash_owned` seed is a bare idempotent `UPDATE … AND is_flash_owned = false`, which matches nothing in step D's empty rehearsal database — that is why it is not written as a guard.
- **The rollback is honest about what it destroys.** It drops the three tables newest-first with **no `CASCADE`** (a dependency nobody planned for should stop the rollback, not be destroyed by it), drops the column, deletes the switch row **before** restoring the 10-key CHECK (the other order fails), and deletes the ledger row. It refuses with no v54 row and refuses while anything later is recorded. The file names the cost in order: agreement acceptances are contractual evidence and unrecoverable; refund recoveries are money owed; subaccount codes can be fetched from Paystack again, but every store's "Get paid" step must be redone.
- **The founder's review added two money-safety indexes** (2026-12-27), each with a shape guard, an index-count guard, a rollback assertion and its own tests: **one store per subaccount code** (global UNIQUE — a code that two stores could hold would settle one shop's sales into another's bank account) and **one recovery per Paystack refund id** (partial UNIQUE — a retried webhook must not double what a store owes). These are the only change in the whole review that moved the AFTER fingerprint, from `089fe0b1…` to `d2358119…` in rehearsal terms, and the delta grew from 22 added statements to 24. The rollback now also asserts that none of the six v54 indexes survives the drops — the money invariants live in indexes, so an index left behind would mean a table left behind.
- **Two corrections to the file itself, one of them caught by the repo's own guard test.**
  - **`pg_get_expr` removed.** My first draft asserted the exact default of `is_flash_owned` by rendering it with `pg_get_expr()`. `PROD_MIGRATIONS.md` §4 step 1 forbids that outright — it locks the table — and v42 only names it in a comment telling the next person not to use it, so v54 would have been the first file to actually do it. It is gone. "boolean, NOT NULL, has a default" is still checked from `pg_attribute`; the default being exactly `false` is enforced the same way `SCHEMA_BASELINE.md` §9 enforces v41's S1 — by step E's fingerprint comparison, which a `DEFAULT true` could not match.
  - **The RLS loop was unrolled.** Section 7 enabled RLS with `FOREACH … EXECUTE format(…)`. `tests/unit/migrationFile.test.js` enforces rule 9 by **reading the file** for `ALTER TABLE <table> ENABLE ROW LEVEL SECURITY` per created table, and it failed the first full-suite run on exactly that. The statement is now written out for each of the three tables, which is what the rule intends: RLS has to be greppable in the file, not assembled at run time.
  - Both changed the file's sha256, so `SHA256SUMS` was regenerated and the rehearsal re-run with the new one; neither changed a single schema object.
- **Files changed.** `src/db/migrations/v54_partner_stores.sql` (new), `src/db/migrations/rollback/v54_partner_stores.rollback.sql` (new), `src/db/migrations/SHA256SUMS` (two lines), `src/db/migrate.js` (the v54 block; `pool.end()` moved into it), `src/config/adminCoverage.js` (three `intentionallyExcluded` entries — a subaccount holds a payment credential, acceptances that an admin can edit are not evidence, and a default resource over `store_refund_recoveries` would let an amount owed be changed with no audit trail; PR 7 gives it a real screen), `scripts/schema-baseline/production_schema_baseline.sql` (the derived AFTER). Tests: a new `tests/integration/partnerStoresMigration.test.js`, and the `LATER` list extended in the six migration tests that must now roll v54 back first — including v53's own, whose "a later migration blocks the rollback" test used a **fake** v54 ledger row and now uses the real one.
- **Fingerprints.** BEFORE `dfca649b…abe8444a` (85,436 bytes, 73 tables) = production today, since v53 was applied on 2026-12-26. AFTER `0dcf30ea52cd47ecb10c9828789fcfc2b4fc0069b5f1c0894f95a4567ef7d811` (90,278 bytes, 76 tables). File sha256 `b553dac8…719e8ec4c`; rollback `9b464c70…718dc7a4`.
- **Verified** (real results, all local, nothing touched production):
  - **Six full rehearsals in all** — three before the founder's review and three after it, the last two with the final file sha — with step D's own `rehearse.sh` in `--network none` `postgres:17` containers: apply → re-apply (unchanged; only the four `CREATE INDEX IF NOT EXISTS` "already exists, skipping" notices) → wrong sha (refused, changed nothing) → rollback (byte-identical fingerprint to BEFORE). Every rehearsal of the final DDL printed the same normalized fingerprints — before `0a7ad53d…`, after_1 = after_2 = after_3 `d235811965441e8b2d8f9e690de9db4d979f20c134de48479b59ebf6636af434`, rolled back `0a7ad53d…` — and the three before the founder's indexes printed after `089fe0b1…`, which is how the two sha-only corrections are shown to have changed no schema at all and the two indexes are shown to be the whole of the schema change. Every container was removed.
  - **Step D's check 5, pre-verified in both directions:** apply `removed=2 added=24 | removed=2 added=24 | SAME`; rollback `removed=24 added=2 | removed=24 added=2 | SAME`.
  - `tests/integration/partnerStoresMigration.test.js`: **21 tests passed**, including that a second store cannot take a subaccount code another store holds — not even after that store's row is superseded — and that the same `paystack_refund_id` cannot be recorded twice while any number of NULLs still can; and including that a second *active* subaccount for one store is refused by the index while a superseded one is allowed, that `draft-0` cannot be accepted twice but `v1` is a new row, and that the full rollback/re-apply cycle restores the exact column, constraint, index, RLS and policy snapshot.
  - The six migration suites whose `LATER` list changed: **63 tests passed**.
  - **Full backend suite: 170 suites / 2809 tests passed**, 547.9 s (`npx jest --runInBand` against the local Docker Postgres at `127.0.0.1:55432`, with v54 applied to it). The baseline before this PR was 169 / 2784: the new suite adds 21 tests and `migrationFile.test.js` adds four per-file checks for v54. **The run before the RLS correction was 169 passed / 1 failed** — `migrationFile.test.js`'s rule-9 check, exactly as it should have.
  - `bash scripts/schema-baseline/schema_check.sh`: **SCHEMA CHECK PASSED**, `0 unaccepted difference(s)`. A fresh database built by `migrate.js` in a throwaway `postgres:17` container has 73 tables against the baseline's 76 (re-run after the founder's two indexes: `fresh dump: bytes=130520 | baseline: bytes=90278`) — the three accepted production-only settlement orphans (FI-065) — so the committed AFTER baseline really is what `migrate.js` produces.
- **Ship:** nothing yet. The founder applies v54 through steps A–E after merge; no deploy, no OTA, no behaviour change either way.

---

## 2026-12-27 — partner stores, Stage 0.1: pickup from the store's own location (`fix/fi094-store-pickup-location`, PR 2 of 14)

Backend only. **No migration, no new dependency, no new env var, no app or portal change.** Closes **FI-094** (Critical for partner stores) and opens **FI-371**.

- **What was wrong.** Every order was stamped with `FLASH_STORE_LOCATION` — the single fixed coordinate of Flash's own shop — whichever store the goods came from. `orderController.createOrder` passed that constant into `Order.create`, which computed the delivery fee from it **before the transaction even opened**, and bound it into `orders.pickup_lat/pickup_lng`. That one value decides three things at once: the delivery fee (haversine pickup→dropoff), where the driver is sent to collect, and which drivers `autoMatchService` offers the order to (it ranks by distance from `orders.pickup_lat/lng`). A second store would have broken all three.
- **What changed.** `Order.create` reads the serving store's row with `lat, lng` (it already read `name, address` for the driver's pickup text), refuses the order if those coordinates are missing or unusable, then computes the fee from them and binds them into the insert. The fee computation **moved inside the transaction**, to just after the store is derived from the locked `flash_inventory` reads — every consumer of it (the premium discount, the total, Flash's commission, the driver's payout) was already below that point, so nothing else moved. `pickup_lat`/`pickup_lng` are **no longer accepted from the caller at all**, the same way `store_id` and `pickup_address` already were not; the controller stopped passing them and no longer imports the constant.
- **The deviation from the approved plan, stated plainly.** The approved wording was "a Flash-owned store with no coordinates falls back to `FLASH_STORE_LOCATION`; a partner store with no location is refused". That distinction needs `stores.is_flash_owned`, which **does not exist until migration v54 (PR 3)**, and PR 2 is specified as having no migration. The two alternatives were both worse: hard-coding Flash Closet's UUID is precisely what the design record §2 argues against, and falling back for *every* store would have preserved the bug for partner stores. So **any** store without coordinates is refused. Production's Flash Closet row holds `-33.884221, 25.5853185` — identical to the constant (founder-verified) — so this is a no-op for every order placed today.
- **The risk that creates, and how it is covered.** The admin panel *can* blank a store's `lat`/`lng` (`edit` is accessible and `nullifyEmptyNonTextFields` writes NULL for a cleared number), and after this PR that stops every checkout from that store. It is therefore **not silent**: a new `store_location_missing` alert event (instant, email) is raised once per store per process, carrying the store id and a direct admin link and **no name, address or coordinate**. Recorded as **FI-371**, to be fixed with PR 9's admin screen — the field has to stay writable until PR 5 gives stores their own location pin.
- **Files changed.** `src/models/Order.js` (the store read, the refusal, the fee move, the insert binds, a `StoreLocationError`), `src/controllers/orderController.js` (stop passing the constant, the 400 + alert branch, the stale "no multi-vendor stores concept" comment), `src/services/alertService.js` (the new event). Tests: a new `tests/integration/storePickupLocation.test.js` and `tests/unit/storeNoLocationAlert.test.js`; `tests/unit/orderPickupAddress.test.js` extended; five integration fixtures given coordinates; `tests/unit/alertStageA2.test.js` now sweeps `orderController.js` for personal data in alert bodies too.
- **Verified** against the local Docker Postgres (`127.0.0.1:55432`), real numbers:
  - **Full backend suite: 169 suites / 2784 tests passed**, 567 s (`npx jest --runInBand`). The baseline before this PR was 167 / 2766.
  - The nine unit suites touching orders and alerts, run first: **122 tests passed**. The six integration suites whose store fixtures changed, plus the new one: **75 tests passed**.
  - Six return/geo suites re-run after two comment-only edits landed mid-run: **239 tests passed**.
  - The proof that matters: in `storePickupLocation.test.js` two shops deliver to the **same** customer and are charged **R90 and R180**, which one fixed pickup constant could not have produced.

---

## 2026-12-27 — partner stores, Stage 0: the design record (`docs/stores-stage0-design`, PR 1 of 14)

Documentation only. **No code, schema, setting or behaviour changed.** First of the fourteen PRs that make it possible for one real partner store to sell on Flash. The founder approved the plan and settled ten decisions on 2026-12-27.

- **The design record** ([`docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md`](audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md)) carries the whole decision: the non-negotiable rule, the production facts it is built on, the 7 Architecture Decision Framework answers, what changes and what stays identical for each audience, how the money works, the gates, how the wrong design is retired, the Paystack test-mode verification plan, the 14 PRs, the ten decisions, and what I could not verify. It supersedes the December audit's §8.3 Stage 0 sketch.
- **The architectural decision is narrower than Stage 1's**: how Flash tells a partner store from its own stock, and how a store's money is routed without Flash touching it. Answer: a `stores.is_flash_owned` flag, a `store_subaccounts` table, and a Paystack split built at payment time. The flag was chosen over hard-coding Flash Closet's UUID (which would spread a production id through the cash guard, the split builder and the approval gate) and over deriving it from "has a subaccount" (which conflates two facts, so a subaccount wrongly attached to Flash Closet would silently route Flash's own takings into it). Routing a split needs **two** independent conditions — the store is not Flash-owned **and** it has an active subaccount.
- **Flash Closet does not change, and the one real risk is named.** PR 2 reads `stores.lat/lng` instead of the constant. The founder checked production: Flash Closet's row is `-33.884221, 25.5853185`, **identical** to `FLASH_STORE_LOCATION`, so it is a no-op — and PR 2 additionally falls back to the constant for a **Flash-owned** store with no coordinates, so even a NULL row cannot move a fee. The founder also confirmed no partner store is approved: the only others are a suspended test store and a rejected one, neither with a location or products. **Corrected 2026-12-27 when PR 2 was built:** the Flash-owned fallback was NOT built — it needed `stores.is_flash_owned`, which only arrives in migration v54 (PR 3). ANY store with no coordinates has its orders refused; see PR 2's entry above and FI-371.
- **A stale fact corrected, in both places.** The December audit (S-10 and §2 step 6) and `roleNav.js`'s comment both say the bank page is hidden because `/banks` fails on production's **test** Paystack key. **Production's key is live and South African** — a real R400 card order was charged and refunded on 2026-12-23, which a `sk_test_` key cannot do, because `paystackService.request` throws on any `sk_test_` call when `NODE_ENV=production`. The audit gets a dated correction note (its own lines are left as written: it is a dated audit, not a living document); `roleNav.js` is corrected in PR 6, where the page it describes is retired for good.
- **The worked example the founder asked for** (design record §5.4): does 10% cover the Paystack fee? **Yes, with room, and Flash's net is never negative.** Five orders priced out, in ex-VAT and inc-VAT columns because the VAT treatment is unconfirmed. Two findings that are not obvious: (1) on **small** items the commission alone does **not** cover the gateway fee and Flash's 25% cut of the delivery fee absorbs it — break-even is an item value of about **R62 near / R107 far** — so the floor on Flash's net per split order is about **R18 near / R38 far** even on a near-worthless item; (2) **Flash pays the gateway fee on the store's share too**, because the fee is charged on the whole transaction, which is what makes the commission rate the real constraint. At 5% the commission alone would be in deficit on any item under about R250.
- **The fee itself is an input, not a fact.** Paystack's official pricing page answers automated fetches with HTTP 403, so the 2.9% + R1.00 figure comes from third-party South African sources and is **flagged as unverified** everywhere it appears. The founder confirms the real rate, and whether 15% VAT is added, from the live dashboard. I made no Paystack API call.
- **The agreement is a marked placeholder, not law** ([`docs/STORE_AGREEMENT_PLACEHOLDER.md`](STORE_AGREEMENT_PLACEHOLDER.md)). Twelve clauses in the order a shop owner meets them, each block marked `[PLACEHOLDER]`, with a banner saying plainly that none of it was written by a lawyer and none may be published or relied on. **Clause 5 is the FI-326 gate** and gets the facts from Paystack's own answers plus the six questions a real clause must settle, including the genuinely contested one (who bears a fraudulent chargeback on correctly-supplied goods). The build version is `draft-0`, so publishing a real `v1` correctly invalidates every test acceptance and asks again. Seven items the founder must settle before drafting are listed, starting with Flash's registered entity name — which is recorded nowhere in this repo.
- **One claim in that document I had to correct against the code.** I first wrote that a store receives no customer name, address or phone. That is true of the **new-order email** (FI-313, deliberately) but **not** of the portal: `storeOrderController` returns `customer_name` and `customer_phone`, and the Orders page displays the name. The POPIA clause now says so rather than claiming otherwise.
- **The website copy** ([`docs/SELL_ON_FLASH_WEBSITE_COPY.md`](SELL_ON_FLASH_WEBSITE_COPY.md)) is written for shop owners, not for this repo, and is copy only: the website is the separate `VuyoMakasana/flash-website-rebuild` repo and **nothing here touches it**. It carries the R500 → R450 worked example at the live 10%, says plainly that Flash never holds their money, and includes alternate wording plus a short "what this page must never say" list — because "usually the next working day" is a settlement promise nobody has observed yet. It is published only if Paystack test mode shows that is true.
- **Two new FIs, both deferred by the founder:** **FI-369** (no per-store opening hours — a shop that closes on Sundays still receives Sunday orders and loses them to the acceptance timeout) and **FI-370** (no store rating exists anywhere; the Stage 0 shop page shows a "Verified shop" badge and claims nothing it cannot back up). Section AJ also maps every existing Stage 0 FI to the PR that closes it, rather than editing nine status cells.
- **Tests.** None, and none are possible: no code changed. Nothing was run and nothing is claimed. The CI suites run on this branch unchanged.
- **Ship:** nothing. No deploy, no migration, no OTA.

---

## 2026-12-26 — the rating pop-up that would not go away (`fix/rating-gate-loop`)

FI-367, from a founder video of order **FLASH-MXUQK7V8-7B59**: the post-delivery rating pop-up returned on every launch, the keyboard covered **Submit Rating** and **Not now** with no way back, and the card jumped as he typed. That order was rated 5 stars on 2026-12-20. Four independent causes, all confirmed in code before anything was changed. No migration, no new dependency, no env var, nothing logged.

- **Cause 1 — the field the gate reads was never sent.** `Order.getUserOrders` is the query behind `GET /orders/my-orders`, the only list `App.js` reads. It selected `return_requested`, `cancellation_reason` and `late_payment_refunded` but **not** `has_rating`; that expression lived only in `getByIdWithDetails`. So the field arrived `undefined`, and `!o.has_rating` read `!undefined` → `true` for **every** completed order. With the `AppState` `'active'` listener that meant a pop-up on every launch *and* every foreground, with no end state — exactly what the video shows. The same `EXISTS` is now in both queries, and `driver_ratings.order_id` carries a unique index, so it is one indexed existence check per row.
- **Cause 2 — the server's refusal was unreadable to the app.** `Rating.submitRating` throws a plain `Error` and `rateDriver`'s catch flattened everything to `400 {error}`, so "you already rated this" and "the network died" were the same answer; the modal's `catch (_e) {}` discarded both and left the pop-up up. The already-rated case — and **only** that case — now answers `409 {error, code: 'ALREADY_RATED'}`, matched on the message the model throws. No new error class, and every other refusal keeps the exact status and message it gave before, which is asserted test by test rather than claimed. `api.js`'s `serverError` already copies `body.code` onto the error, so **`api.js` needed no change**.
- **Cause 3 — no keyboard handling at all, and an ancestor one would not have helped.** A React Native `Modal` renders in its own native view hierarchy, so a `KeyboardAvoidingView` outside it does nothing for content inside. The card is vertically centred, so the keyboard sits straight over its lower half. Now: `KeyboardAvoidingView` **inside** the `Modal`, a `ScrollView` with `keyboardShouldPersistTaps="handled"` (the pattern `AddressScreen`'s own modal already uses, `:307-325`), `maxHeight: 120` on the comment box, `returnKeyType="done"` and `submitBehavior="blurAndSubmit"`.
- **`submitBehavior`, verified rather than assumed.** Read in the installed `react-native@0.81.5` `TextInput.d.ts`: `blurOnSubmit` is deprecated and *overridden by* `submitBehavior`, and for a **multiline** input an unset value defaults to `'newline'`. That is precisely why Return grew the box instead of putting the keyboard away. `onSubmitEditing` is deliberately **not** wired, so Return closes the keyboard and keeps the comment rather than posting the rating behind the customer's back.
- **The backdrop had to move, and that is the subtle half of the fix.** My first version put the dismiss-the-keyboard `Pressable` as a **sibling behind** the full-size `ScrollView`. A sibling behind a hit-testable, full-bleed view is never reached by a tap: it would have looked correct in review and done nothing on a phone. It is now the first child of the scroll content, with the card rendered after it so the card stays on top and stays tappable. A test pins it there. The backdrop dismisses the keyboard **only** — "Not now" is still the only way out, which is the founder's original design.
- **Cause 4 — no cap, so the box grew without bound.** `maxLength={500}` in the app. **No length rejection was added server-side,** on the founder's correction: `Rating.submitRating` already truncates with `String(comment).slice(0, 1000)`, and app versions already in the field send no `maxLength`, so a rejecting validator would turn today's silent truncation into a `400` for existing installs. The route type-checks `comment` only (`isString`, `optional({ values: 'null' })`).
- **The gate itself is narrowed twice,** so it can only open for an order the server will actually accept: `status === 'completed'` **only** (not `'delivered'` — `Rating.submitRating` refuses anything else, so a delivered-but-not-completed order used to raise a pop-up whose Submit could never work), **and** `has_rating === false` rather than `!has_rating`, so an older server that still omits the field reads as "don't know" and nobody gets nagged.
- **A failed submit now says so,** with the server's own sentence when there is one, and keeps the stars and the comment so Submit can be tapped again.
- **Audit — every `TextInput` inside a `Modal`, both apps.** `RatingGateModal` was the only trap. `AddressScreen` is clean (and was the reference). `SizingScreen`'s modal is a read-only "How to measure" guide with no `TextInput`. `CheckoutScreen`'s only modal is `DropoffPinModal`, which has none. `FeedReportSheet` is partly exposed — it has a `KeyboardAvoidingView`, a `maxLength`, a bottom-sheet layout and a closing backdrop, but no inner `ScrollView` and no `submitBehavior`; recorded as **FI-368**, with only the founder-approved one-line `maxHeight: 120` shipped here. The **driver app has zero** `TextInput`s inside any `Modal`, so **no driver OTA**.
- **What jest cannot prove.** There is no keyboard and no native layout in the test environment, so **no test here shows that Submit and Not now are visible with the keyboard up** — only a real phone can. The tests assert the props and the component tree that make it work: that the `ScrollView` exists and carries `keyboardShouldPersistTaps="handled"`, that the backdrop is inside it, that the input has `maxHeight`, `maxLength`, `returnKeyType` and `submitBehavior` and no `onSubmitEditing`, and that both buttons are inside the scrollable area.
- **Founder review round 1 (cosmetic, one layer too many).** `s.flex` carried the `rgba(0,0,0,0.6)` dim **and** was applied to both the `KeyboardAvoidingView` and the `ScrollView`, so two translucent layers composed: 1 − 0.4 × 0.4 = **0.84**, a backdrop ~84% dark instead of the 60% intended. The colour now sits on one layer only (`s.dim` on the KAV); both keep `flex: 1`. A test pins it, so it cannot come back.
- **Tests.** 52 added or changed across four files. Backend: 12 in `tests/unit/rateDriverAlreadyRated.test.js` (the 409 and its code; `201` unchanged on a first rating; five other refusals each still `400` with **no** code, so nothing else moved; the 404 and the no-driver 400 still short-circuit before `Rating` runs; a 900-character comment passed through untouched) and 9 in `tests/integration/ratingGateHasRating.test.js` against a real Postgres (`has_rating` explicitly `false` for an unrated order and `true` for a rated one, both correct in the same page for the same customer, surviving pagination, agreeing with `getByIdWithDetails`; a second rating refused with the exact message the controller maps, the first rating not overwritten; a `delivered` order still unratable; a 1500-character comment **truncated to 1000, not refused**). Customer app: `RatingGateModal.test.js` 10 → 22 (a failing submit shows the message and keeps the pop-up and the stars; `ALREADY_RATED` closes it like a success; the keyboard props; the backdrop inside the `ScrollView`; one dim layer; the cap) and a new `RatingGateOpensFor.test.js` with 19, which **executes the real predicate** — it reads `App.js`, extracts the `.find()` text and runs it with `new Function`, so it cannot drift from the shipped code and fails loudly if the shape changes. **Full suites, real numbers:** backend **167 suites / 2766 tests pass** in one `--runInBand` run (unit and integration together, 12 m 12 s; 165/2745 before, and the two new files account for the whole difference — CI reports the two directories separately). Customer app **50 suites / 460 tests pass** (49/430 before). The driver app was not run and did not need to be: no driver file is touched.
- **Ship order:** **backend deploy first, then the customer OTA on runtime 1.1.0.** That order matters: the app's new gate requires an explicit `has_rating === false`, so on the old backend (which omits the field) the pop-up simply never opens — annoying but harmless — whereas an OTA-first release would leave `ALREADY_RATED` unreachable and the loop unbroken. Better still, the backend deploy on its own already breaks the loop for every phone that has **not** taken the OTA: the old app's `!o.has_rating` reads `!true` for a rated order once the field is actually sent, so the pop-up stops coming back even before the app update reaches anyone. The OTA adds the keyboard fix, the error message and the `completed`-only gate.

---

## 2026-12-26 — the trusted-driver window starts when the order becomes available (`fix/fi366-trusted-window-start`)

FI-366, the founder's decision, built exactly as specified. Backend only. No migration, no new dependency, no env var, nothing logged.

- **The window used to be dead on arrival.** `Order.create` stamped `preferred_driver_expires_at = now + 3 minutes` at checkout — three states before a driver can see the order. A driver cannot see one until `waiting_for_driver`, and `ALLOWED_TRANSITIONS` has **no** path from `paid` to there: store acceptance is mandatory (`STORE_ACCEPTANCE_WINDOW_MINUTES = 15`) and `preparing` has a 30-minute timeout. So the platform treats up to 45 minutes as normal where the window allowed 3, and for the trusted driver to get any exclusivity at all, payment, the store accepting *and* the store marking it ready would have had to land inside 3 minutes of checkout. The feature was close to cosmetic.
- **It now starts on entering `waiting_for_driver`, still 3 minutes,** set by a `CASE` inside `updateOrderStatus`'s **existing** UPDATE — the same statement that writes the status — guarded on `preferred_driver_id IS NOT NULL`.
- **Why that statement and not `markReadyForPickup`.** Every reader treats a NULL expiry as *open to everybody* (branch 3 of `Driver.js`'s four-branch filter). Setting the window in a second, later UPDATE would therefore leave a real interval — short, but real — in which `getAvailableOrders` hands a reserved order to the whole pool. Same statement, no such interval, and nothing a future caller can forget to do.
- **`NOW()` is deliberately the database clock,** the same one the later `preferred_driver_expires_at <= NOW()` comparisons run against, so there is no app/database skew to reason about. `make_interval(mins => $n)` is already the codebase's idiom.
- **The notification needed no code change at all.** `markReadyForPickup` already reads the row `updateOrderStatus` returns, so that row now carries the freshly-set window and both the socket event and `notifyDriversNewOrder` scope to the trusted driver by themselves. Point 2 of the decision falls out of point 1; it is covered by tests rather than by new code.
- **No new window on a re-queue,** two ways over. `requeueOrderForDriverSearch` has its own UPDATE and clears the preference (FI-362), so its row reaches `waiting_for_driver` with `preferred_driver_id` NULL and the `CASE` does nothing. And a repeat call cannot push the expiry forward: `updateOrderStatus` short-circuits on `currentState === targetState` and returns **before** the UPDATE. I had planned to assert that re-entry throws as an illegal transition — the short-circuit means it returns the row untouched instead, which is a stronger guarantee than the one I claimed, and the test now pins the real behaviour.
- **`Order.create` stores NULL,** and `TRUSTED_DRIVER_WINDOW_MINUTES` moved from a local const there to an exported const on the state machine, which owns the lifecycle.
- **`Payment.js`'s payment-time driver broadcast is removed,** with the preferred-driver re-fetch that existed only to scope it. It emitted `new_order_available` the moment a customer chose cash, for an order the same transaction then moved to `pending_store_acceptance` — or to `scheduled_for_morning` when Flash is closed, hours before anyone could act. No driver could see it or accept it, so it was wrong for **every** driver, not only a trusted one. It also fired **before COMMIT**, on the controller's `externalClient`, so a rollback left drivers notified about an order that never reached that state. `paymentController.cashOnDelivery`'s own comment already said this notification had moved to `markReadyForPickup()`; only the emit was left behind. `markReadyForPickup` does cover cash — `isCashDelivery` on the socket event and the same flag to the push — and `Payment.js` sent no pushes at all, so nothing is lost.
- **Cash kill switch — the founder's correction was right and my earlier note was wrong.** There is one, and nothing bypasses it. `POST /payments/cash-on-delivery` carries `requireFeature('cash_orders')` (`paymentRoutes.js:33`), production value `false` since 2026-12-08 per his check. Traced every path: `Payment.cashOnDelivery` is the only writer of `payment_method='cash'` / `is_cash_delivery=true` in `src/`, its only caller is `paymentController.cashOnDelivery`, and that controller's only route is the gated one. `Order.create` never sets `payment_method` (no column default, so NULL until a payment path sets it); AdminJS has `edit`/`new`/`delete` all `isAccessible: false` on orders; and the remaining cash routes only act on an order that is already cash — ungated on purpose, so an order placed before the switch went off can still be completed.
- **Tests.** 31 added across three files: 16 in `trustedWindowStart.test.js` (which statement sets it, when the flag is on, the notification following the fresh window, the cash flag surviving), 8 in `trustedWindowNotAtCreation.test.js` (`Order.create` stores NULL; `Payment.cashOnDelivery` emits nothing yet still writes the order and returns its payload), and 7 in `tests/integration/trustedWindowStart.test.js` against a real Postgres and a real clock — an hour-old order marked ready gets an expiry ~3 minutes from **that** moment and about an hour after `created_at`, which the old behaviour could never produce, plus the exclusivity exercised through the real readers (the four-branch SQL filter, the assignment gate and auto-match) rather than re-stated in JS. One test needed a third, never-assigned driver: the nearest-driver query correctly excludes drivers already holding an order, and the earlier tests had legitimately taken both. Backend unit **130 suites / 2392 tests pass**; integration **35 / 353 pass**. No app code changed.
- **Ship:** a **backend deploy**. No OTA — no app file is touched.

---

## 2026-12-26 — the trusted-driver window and the CI image (`fix/trusted-window-and-ci-image`)

The small follow-up PR agreed after the tracking & chat series. Backend only. No migration, no new dependency, no env var, nothing logged.

- **FI-361 — auto-match wrote an order off permanently.** `autoAssignNearestDriver` opened with `if (order.delivery_mode !== "fleet" || order.preferred_driver_id) return null;` — a bare presence check with **no expiry test**, and the SELECT above it did not even fetch `preferred_driver_expires_at`. It was the only reader of that field in the codebase without an expiry check: `assignDriver`'s window gate, `markReadyForPickup`, `notifyDriversNewOrder` and `Payment.js`'s cash broadcast all spell the test the same way, and `Driver.js` does it in four SQL branches. So an order that ever had a preferred driver lost auto-matching forever, long after the 3-minute window died. It now skips only while the window is **live**, using the identical `hasUnexpiredPreference` shape; an id with a NULL expiry counts as open, which is that filter's third branch. **Inside the 3 minutes nothing changed** — it returns before the driver query, which is asserted rather than claimed.
- **The founder asked for a second check, under `FOR UPDATE`.** Auto-match's own `assignDriver` call now passes `enforceTrustedDriverWindow: true`. My argument that this was unnecessary — the expiry is monotonic, written once by `Order.create` and only ever cleared, so a window dead at the SELECT cannot be alive at the UPDATE — holds **today** and stops holding the day FI-366's likely fix lands, which is the founder's point and a better reason than mine. From then on that flag is the only thing standing between auto-match and handing a reserved order to a stranger.
- **FI-362 — a re-queue left the preference pointing at the driver who quit.** The UPDATE now also sets `preferred_driver_id = NULL, preferred_driver_expires_at = NULL`. Both columns are already nullable, so this is a value change, not a schema change — no migration. It fixes a real split: the preferred-driver-only offer push went back to the driver who had just given the order back **and to nobody else**, while `offerRequeuedOrder`'s `driver_pool` socket broadcast went to everyone, so one order was offered to two different audiences at once. Both paths now agree, and with FI-361 auto-match considers the order too.
- **Checked rather than assumed: nothing reads that field back.** It is write-only from the client's side — the customer app only ever *sends* it at checkout (`requestedDriverId` into `FlashContext.js:347`, then `orderController:139`), no screen in either app displays it, and no API response returns it. `orderController.selectDriver` never consults it either, so a customer can still re-pick the same driver after a re-queue.
- **The characterisation test was inverted, not deleted.** `trustedDriverRegression.test.js` describe 2 used to assert the opposite — that the UPDATE never mentioned `preferred_driver` and that both columns survived. That was the record of the bug, written while item (d) was built and deliberately left unfixed then. The assertions are flipped and the fixture now nulls both columns, because the fake has to model what Postgres really returns. Describes 1, 3 and 4 (the trusted driver accepting inside the window, rejoining after eviction, other drivers blocked then free, `selectDriver` exempt) are untouched and still pass.
- **A mock cannot prove a column is NULL,** so `tests/integration/trustedDriverRequeue.test.js` inserts a real order with a live window, re-queues it for real, and reads both columns back out of Postgres — plus the rollback case, where the live window must survive untouched.
- **FI-365 — the CI Postgres image.** `.github/workflows/ci.yml:16` is now `mirror.gcr.io/library/postgres:15`. It is the file's only `image:` key and the only line changed. The ECR "Data limit exceeded" pull had failed the Backend job with no test run at all on #163, #166, #168 and #169. The real proof is a Backend job that actually pulled from the mirror, so this PR's own run is the evidence.
- **FI-366 recorded, not fixed, on the founder's instruction** — and his hypothesis is **confirmed, with the gap wider than he described**. The window is written once at order creation (3 minutes), but drivers cannot see the order until `waiting_for_driver`, and `ALLOWED_TRANSITIONS` has **no** path from `paid` there: store acceptance is mandatory, its window is 15 minutes and `preparing` has a 30-minute timeout. So the platform treats up to 45 minutes as normal where the window allows 3, and for the trusted driver to get any exclusivity, payment, the store accepting and the store marking it ready would all have to land inside 3 minutes of checkout. A second symptom he did not name: `Payment.js`'s cash broadcast fires at `paid` and, if the window is somehow still alive, notifies **only** the trusted driver about an order `getAvailableOrders` will not return to them yet. This also explains why FI-361 was cheap to miss — the window it was keyed on was already dead by the time anyone looked.
- **Tests.** 14 added or changed: 11 in `autoMatchTrustedWindow.test.js` (new), describe 2 of `trustedDriverRegression.test.js` rewritten from 1 test to 4, and 3 in `trustedDriverRequeue.test.js` (new, real database). Backend unit **128 suites / 2368 tests pass**; integration **34 / 346 pass**. No app code changed, so no app suite was affected.
- **Ship:** a **backend deploy**. No OTA — no app file is touched.

---

## 2026-12-26 — tracking & chat housekeeping (`fix/tracking-g-housekeeping`)

Item (g), the last of the series. Backend plus one customer-app test. No migration, no new dependency, no env var, nothing logged.

- **FI-364 — `POST /drivers/location`'s unchecked `orderId`.** It went straight into `Driver.updateLocation`'s `SELECT 1 FROM orders WHERE id=$1` against a `uuid` column, so a malformed value raised pg `22P02` and answered 500. Fixed as instructed: `body("orderId").optional({ values: "null" }).matches(UUID_RE)`, reusing `UUID_RE` from `middleware/validation.js`. Two things checked rather than assumed: `values: 'null'` really does mean `value != null` (installed express-validator 7.3.2, `lib/context.js:28`), and both driver-app callers send `orderId: undefined`, which `JSON.stringify` drops from the body entirely — so **no live client changes behaviour**. `''` is now refused, correctly: it was one of the values that reached the uuid query.
- **FI-338 — the socket rate limiters counted connections, not callers.** Keyed on `socket.id`, which socket.io regenerates on every reconnect, so anything that wanted past a limit only had to reconnect. Now keyed on `${socket.userRole}:${socket.userId}`, which survives reconnects. Four handlers also had **no limit at all**; all four are limited now, and `join_driver_pool` is the one that mattered — it runs a database query per event and was the only unlimited handler that cost anything to serve.
- **The audit's fix for FI-338 would have made it worse, and this is the second time.** It recommended keying on `socket.data.userId`. That property does not exist in this codebase: the auth middleware sets `socket.userId` and `socket.userRole` directly and never writes `socket.data`. Keying on it would have put **every connected client on the instance into one bucket** keyed `undefined:undefined` — strictly worse than the `socket.id` it replaced. Exactly the same `socket.data` mistake as its FI-329 recommendation (item d), so that is twice in one audit; worth remembering when reading the remaining T-numbers.
- **FI-337 — the unbounded ping-counter map.** `Driver._pingCounters` held one entry per driver who had pinged since the process started and nothing ever removed any of them. Entries now carry `{ count, seenAt }`, and a sweep inside `updateLocation` drops anything unseen for 30 minutes, at most one pass every 10 minutes — no new timer, no new call site. **Not** keyed off a terminal order state as the register suggested: the counter is per *driver*, not per order, so an order ending says nothing about whether that driver is still delivering something else; time since the last ping is the fact that matches what the map actually holds. Redis was not used either — it would turn a per-process optimisation into a network round-trip on every ping to fix a leak of one UUID and one integer per driver.
- **FI-340 — pinned, not changed.** `new_message` is emitted twice (to `order:<id>` and to the recipient's personal room), which is harmless only because `ChatScreen` de-dupes by `m.id`. The register said "recorded so nobody removes the de-dupe later"; a comment cannot enforce that, so there is now a test that can. The duplicate emit itself is deliberately left alone: both rooms have a reason to exist (a customer who is not on the chat screen is in their personal room only), so dropping either would silently lose messages for somebody.
- **Left open on purpose, with reasons.** **FI-336** (3-5 database queries per ping): its own row says measure with `pg_stat_statements` first, and nothing has been measured — guessing at the ETA `SELECT` would be exactly the premature optimisation the row warns about. **FI-341** (two in-flight pings landing out of order): a `WHERE updated_at < $ts` guard is a behaviour change to the live location write, not housekeeping, and it wants its own think about clock skew between a phone and the server.
- **Also recorded this round:** FI-333 is marked **shipped but NOT field-proven** at the founder's instruction, until he tests it on a network that really blocks WebSocket. **FI-365 is approved** — `mirror.gcr.io/library/postgres:15` in the follow-up PR, everything else in `ci.yml` unchanged, with the Docker Hub + account-token fallback written onto the FI as asked.
- **Tests.** 25 added or changed, all passing: 6 in `socketRateLimitKey.test.js` (the reconnect bypass closed, a different user unaffected, the same id under two roles kept separate, `join_driver_pool` stopping at the database, the four previously-unlimited handlers, and that normal use spends 4 of 120), 6 in `driverPingCounterPrune.test.js` (idle dropped, active untouched at the 29-minute edge, the 10-minute sweep guard, the "every 5th ping" history write still landing on the 5th, and that a swept driver simply restarts the cycle), 9 added to `driverLocationRoute.test.js` (13 — 22) and 4 in `flash-user-app/__tests__/ChatMessageDedupe.test.js`. Backend unit **127 suites / 2354 tests**; integration **33 / 343**; customer app **49 / 430**; driver app **17 / 154**.
- **Ship:** a **backend deploy**. No OTA — the only app-side change is a test file.

---

## 2026-12-26 — the customer socket falls back to polling (`fix/tracking-e-socket-transports`)

Item (e) of seven. Customer app only, one file plus tests. No backend change, no migration, no new dependency, no env var.

- **FI-333 / T-05.** `transports: ['websocket']` meant a network that blocks or mangles WebSocket upgrades got **no socket at all**: live tracking fell back to its 30 s poller and chat got nothing (which is why item (c)'s fallback poller mattered). Not an observed South African carrier failure " + D + " a known class of failure, as the audit said.
- **The approved one-liner would not have fixed it, and I checked rather than assumed.** The audit recommended `transports: ['websocket', 'polling']`, calling it "socket.io's own default". Both halves of that are wrong, verified against the **installed** `engine.io-client` 6.6.5 rather than from memory:
  - socket.io's actual default is `['polling', 'websocket']` " + D + " polling first, then an upgrade.
  - `tryAllTransports` defaults to **false** (`build/cjs/socket.d.ts:73-78`), and while it is false a failure of the **first** transport emits `error` and closes the connection instead of shifting to the next one in the list (`SocketWithoutUpgrade._onError`, `build/cjs/socket.js:509-519`). Listing `polling` second without that option would have changed nothing at all.
- **What shipped:** `transports: ['websocket', 'polling']` **plus `tryAllTransports: true`**. WebSocket stays first deliberately: on a network that works, behaviour is byte-for-byte what it was (no polling handshake, no upgrade round-trip), and the cost is paid only where it is needed. The alternative " + D + " deleting the line for socket.io's polling-first default " + D + " would have put every customer on HTTP long-polling for the first part of every connection and made FI-357's sticky-session requirement apply to all of them.
- **FI-357 is now live, not hypothetical.** Polling can happen, so the sticky-session question has to be settled **before** a second instance rather than alongside it. L-19 in `LAUNCH_INFRA_CHECKLIST.md` updated to say so, and to record that the exposure is narrower than the audit assumed: on a second instance it would be customers on WebSocket-hostile networks failing to connect, not everybody. Render runs one instance today (founder-checked), so nothing is broken now.
- **The driver app is untouched.** Its identical line is **FI-356**, scoped out by the founder until FI-333 is proven on a real phone. That row previously called it "the same one-line fix"; corrected, because it is two lines or neither.
- **FI-365 recorded** (founder observation): CI's `public.ecr.aws/docker/library/postgres:15` has failed the Backend job with `Data limit exceeded` on #163, #166, #168 and #169 " + D + " no test run, a manual re-run each time. Approved for the follow-up PR with FI-361/FI-362, written up for approval first because it is a CI change. Recommendation `mirror.gcr.io/library/postgres:15`, checked from here: it answers the manifest **200 anonymously** where ECR answers 401, and pulls from it do not count against Docker Hub's limits. Cache-only, so the caveat is stated in the FI.
- **Tests.** 5 new in `__tests__/LiveSocketTransports.test.js`, pinning the list, the order, the flag, that the `auth` callback still works, and that the `io()` call carries only those three options. Customer app suite **48 suites / 426 tests**, all passing (was 47 / 421). No backend file changed, so the backend suites were **not** re-run for this PR; they were last run green on item (d) at 125 / 2342 unit and 33 / 334 integration.
- **Ship:** a **customer OTA** (runtime 1.1.0). No backend deploy. Needs a real-phone check on a WebSocket-hostile network " + D + " the checklist is in the PR.

---

## 2026-12-26 — a driver who loses an order leaves its rooms (`fix/tracking-d-room-eviction`)

Item (d) of seven. Backend only. No migration, no new dependency, no env var.

- **FI-329 / T-01 (High, privacy).** Every `leave` call in the backend was client-initiated (`stop_tracking`, `leave_order_chat`, `leave_driver_pool`), so the server never removed anybody from anything. When the reassign cron or a driver's own cancellation moved an order on, the previous driver's socket stayed in `order:<id>` and `chat:<id>` and kept receiving the **new** driver's live position, the customer's chat messages and the order's status events until their app happened to close. They could not send — ownership is re-checked on every write path — only read. The customer had no way to know.
- **FI-335 / T-07, which had to ship with it.** `ORDER_ACCESS_CACHE_TTL_MS` is 30 s, so without invalidation a stale `allowed: true` kept letting the old driver through the `driver_location_update` gate for up to half a minute after the eviction.
- **The audit's proposed fix would have matched nobody.** It filtered `fetchSockets()` on `s.data?.userId` / `s.data?.role`. This codebase sets `socket.userId` / `socket.userRole` / `socket.userStatus` directly and never touches `socket.data`, and `.data` is the only thing a `RemoteSocket` exposes across an adapter — so the filter would have silently found zero sockets. Used ``io.in(`driver:<id>`).socketsLeave([...])`` instead: an adapter operation, so it reaches every instance with nothing to serialise, and every socket already joins `${role}:${id}` on connection.
- **Always after COMMIT.** One `releaseOrderRooms(io, orderId, driverId)` helper in the state machine, called beside each existing `emitOrderUpdate`, following the `if (!externalClient)` rule the file already documents. An eviction inside a transaction that then rolled back would remove a driver from rooms they still own, with nothing to put them back. It never throws and logs nothing — an order id and a driver id do not belong in a log line.
- **Every `orders.driver_id` write path was checked, as asked.** There are exactly four. `assignDriver` (invalidate only — it throws unless `driver_id` was NULL, so there is nobody to evict) and `requeueOrderForDriverSearch` (evict + invalidate, at all three commit points: its own, `driverController.cancelAssignedOrder`'s and the reassign cron's). The other two — `Driver.acceptOrder` and `Order.updateStatus` — have **no callers anywhere**; recorded as **FI-363** to delete later rather than touched here. AdminJS cannot write the column: `edit`/`new`/`delete`/`bulkDelete` are all `isAccessible: false` and its three custom actions go through the state machine.
- **Terminal states: `completed` and `cancelled` only.** Deliberately **not** `delivered` — `delivered → completed` still carries the return-review window and the chat may still be needed. Pinned by a test so a later tidy-up cannot quietly add it. `rejectPendingAcceptance` gets the call too, even though a `pending_store_acceptance` order can never have a driver, so that path cannot drift from the rule.
- **Two terminal paths were missed first time round; the founder's review of #169 caught both.** `orderController.cancelOrder` (a customer cancelling pre-pickup with a driver assigned — FI-329's *exact* case; it already emitted `order_cancelled` to `driver:<id>` but never left the rooms) and `paymentController.confirmCashReceived` (`completed` via `externalClient`). Both join the transaction, so `updateOrderStatus`'s own post-COMMIT release never ran and neither caller fired it. Fixed before merge, each with three tests including a rollback case. Every other `externalClient` caller was then checked against the code, not assumed: `cancelAbandonedPaymentPendingOrders` (`payment_pending`), `cancelStalePreparingOrders` (`preparing`), `cancelNoDriverOrders` (`AND driver_id IS NULL`, re-checked under `FOR UPDATE`) and `paymentReconciliationJob` (`created`/`payment_pending`) can never have a driver, because `driver_id` is only ever written by `assignDriver`, which requires `waiting_for_driver`; `unpaidOrderCancellation` is a post-commit side-effect helper, not a caller; `driverController._submitProofPhoto` only reaches `picked_up`/`delivered`; `cashOnDelivery` only `paid`/`scheduled_for_morning`/`pending_store_acceptance`; the generic status endpoint refuses `cancelled` outright and passes no `externalClient`.
- **`requeueOrderForDriverSearch` now returns `previous_driver_id`.** `driver_id` is NULL on the returned row by definition, so the driver who just lost the order was otherwise unrecoverable to the two callers that own the side effects. Additive: every existing destructure is unaffected.
- **Trusted drivers are unchanged, proved two ways.** A preferred driver is never in `order:<id>` before accepting (the join requires `orders.driver_id = them`), and `invalidateOrderAccess` can only DELETE entries — there is no branch that writes a value, so it cannot manufacture a "no". On `assignDriver` it is in fact the opposite fix: it clears a stale `allowed: false` cached by a driver who opened the order screen moments before being assigned.
- **Found, recorded, not fixed.** **FI-361** (High): `autoAssignNearestDriver` skips any order with a `preferred_driver_id` with **no expiry check**, so an order that ever had a preferred driver is never auto-matched again — the founder has confirmed this is a bug and wants it in its own small PR after this series. **FI-362**: a re-queue leaves `preferred_driver_id` pointing at the driver who cancelled, and `offerRequeuedOrder` broadcasts to the whole pool while the push scopes to that one driver — **the founder decided the same day to clear the preference on a re-queue**, built in FI-361's follow-up PR, not here; the characterisation test is updated then. **FI-363** (the two dead write paths). **FI-364**: `POST /drivers/location` still passes `req.body.orderId` unchecked into a uuid query — the same class as FI-355, to be fixed in item (g).
- **Tests.** 36 added or changed, all passing. 9 added to `socketServer.test.js` (30 → 39: both helpers, the falsy guards, that a thrown adapter call cannot propagate, that only that order's cache keys go and `order-9` does not match `order-99`, and an end-to-end proof that the gate re-reads and refuses after invalidation). 15 in `orderRoomEviction.test.js` (which transitions release, the COMMIT-then-release ordering as a real ordered timeline, nothing on rollback, nothing on `delivered`, nothing when an `externalClient` owns the side effects, and that the helper logs nothing). 7 in `trustedDriverRegression.test.js` (the founder's points 1–4 against the real state machine, plus the characterisation of what a re-queue does to the window). 5 in `trustedDriverCallSites.test.js` (`acceptOrder` still passes `enforceTrustedDriverWindow: true`, `selectDriver` still omits it for a non-preferred driver, the four-branch available-orders filter, and the preferred-driver push still scoped to one driver). 4 in `tests/integration/orderRoomEviction.test.js` against a real Postgres with the **real** socket module. Backend unit **125 suites / 2342 tests**; integration **33 / 334**.
- **Ship:** a **backend deploy**. No OTA — no app file changed.

---

## 2026-12-26 — lat/lng is validated on both write paths (`fix/tracking-b-coord-validation`)

Item (b) of seven. Backend only. Also the day Docker Desktop had to be revived (see below).

- **FI-331 / T-03 + T-10.** `POST /api/drivers/location` had no `validate()` at all, and the controller's whole check was `if (!lat || !lng)` — no type check, no range check, and falsy for a **genuine 0**. So `"abc"`, `NaN` and `999` were written to `drivers.current_lat/lng`, persisted to `driver_locations`, fed into the ETA and broadcast to the customer's map, while a driver on the equator or the prime meridian was refused. The socket handler `driver_location_update` relayed `{lat, lng}` with no check whatsoever.
- **One helper, two callers.** `isValidCoordinate(lat, lng)` in `utils/helpers.js`, next to the project's other numeric validators. The REST route uses the existing `validate()` middleware as asked; the socket handler calls the helper directly, because `validate()` is Express middleware and cannot run on a socket event — that is the whole reason a shared helper exists rather than only a validation chain. Checked for something existing first: `geoBoundary.isWithinNelsonMandelaBay()` is the service-area polygon, far too strict for a driver ping, so reuse there would have been wrong.
- **FI-355, folded in on the founder's instruction.** `orderId` went straight into `WHERE id = $1` on a `uuid` column, so a malformed value raised pg `22P02` inside an async handler — an unhandled rejection, logged and sent to Sentry on every bad value. One line reusing `UUID_RE` from `middleware/validation.js`, not a second copy of the pattern.
- **FI-339 closed by decision.** `driver_location_update` is kept and validated. Re-checked: a `grep` for the quoted event name across the repo finds only the handler and its own tests, so no client emits it — but it already had three authorization tests, and the real risk was that it was unvalidated, not that it was unused. A comment on the handler now records that no client emits it today.
- **An existing test was wrong, not the guard.** Three `driver_location_update` tests passed `orderId: 'o1'`, which was never a valid order id and only worked because nothing checked. They now use a real UUID. That is a real behaviour change recorded, not a guard weakened to suit a test.
- **Tests.** 40 added or changed, all passing: 15 in `driverLocationValidation.test.js` (the helper, including 0, numeric strings, the exact bounds, and `null`/`''` not being read as 0; plus the controller writing a 0 instead of refusing it), 12 added to `socketServer.test.js` (18 → 30), and 13 in `driverLocationRoute.test.js` driving the real route chain through supertest, including that the 400 names the field and echoes no coordinates. Backend unit **122 suites / 2301 tests**; integration **32 / 330**.
- **Ship:** a **backend deploy**. No OTA.

---

## 2026-12-26 — chat keeps working with the socket down, and the stale-location banner stops lying (`fix/tracking-c-chat-poller`)

Item (c) of seven. Customer app only; #166 (item a) merged first.

- **FI-332: chat had no fallback.** `TrackingScreen` polls every 30 s while its socket is down; `ChatScreen` had nothing — so with a wedged socket the customer saw no new messages at all, while still being able to *send* over HTTP, which made it look like the driver was ignoring them. Fixed by mirroring Tracking's proven pattern: one poller on `disconnect`/`connect_error`, stopped on `connect` and on unmount, the same 30 s constant, with `pollOnce` being the existing history read so `mergeMessages()`'s de-dupe already covers it. `poller` lives in the effect body, not inside `init()`, so the cleanup clears it however far `init()` got — FI-023's leak class cannot recur.
- **FI-359: the banner told the customer something untrue.** It ended "Flash support has been notified", shown after 5 minutes of silence. Checked in the code first, as asked: the admin alert comes from `flag-driver-connection-lost`, which fires only after `DRIVER_SILENT_MINUTES = 25` and runs **every 10 minutes** — so 25-35 minutes, not 5. And it selects `o.status IN ('picked_up', 'in_transit')` only, while the banner shows in all four active statuses, so before pickup the sentence was false outright rather than merely early. The promise is now made only where it is kept.
- **FI-360, found while fixing FI-359 and recorded, not fixed.** Nobody is alerted about a silent driver in `driver_assigned`/`driver_arrived_store`. Extending the cron's status filter is a founder decision: it would alert on every driver whose phone sleeps between accepting and arriving, so the statuses and the threshold want deciding together.
- **Tests.** 12 new, all passing: 4 on the chat poller (one poller from five failed attempts, stops on reconnect, stops on unmount, a poll overlapping a live message neither duplicates nor drops it) and 8 pinning the banner wording across all four statuses. Customer app suite 47 suites / 421 tests, all passed.
- **Ship:** a **customer OTA, runtime 1.1.0**. No backend deploy, no driver OTA. The founder publishes it.

---

## 2026-12-26 — the driver app posts the newest location fix (`fix/tracking-a-newest-fix`)

Item (a) of seven from the 22 Dec tracking & chat audit. FI-330, the most likely cause of "the map says he's somewhere he isn't".

- **The bug.** `backgroundLocationTask.js:87` read `data.locations[0].coords`. The OS does not always deliver one fix at a time: after the phone has been asleep, or while Android batches to save battery, several queued fixes arrive together, and the array's order is not part of `expo-location`'s contract. Taking index 0 could post a position the driver had already left — so the customer's marker went backwards, or sat somewhere stale, looking exactly as "live" as a fresh fix, and the ETA computed from it was wrong for the same reason.
- **The fix.** A small exported `newestLocation(locations)` picks the fix with the greatest `timestamp`. A fix without a usable timestamp never beats one that has it; if none of them do, the last element wins, which is what taking the last index would do. Still one point per batch, same endpoint, same payload. No coordinates are logged.
- **Tests.** 10 new, all passing: six on the chooser (out-of-order batch, single fix, timestamped beats untimestamped in both array orders, no-timestamp fallback, entries with no `coords`, empty/missing) and four driving the **real task handler** captured from `TaskManager.defineTask`, proving the POST body carries the newest fix and that an empty batch, an unusable batch and a task error still post nothing.
- **Also in this PR, docs only.** FI-354 (a store signing up through the store portal alerts nobody and the evening digest does not count it — verified in the code, to be fixed with Stage 0.8), FI-356 (the driver app's socket is WebSocket-only too) and FI-357 (polling needs sticky sessions past one instance). Item (f)/FI-334 is **deferred** by the founder and recorded as L-19 in `LAUNCH_INFRA_CHECKLIST.md`. The register's claim that the customer map has no staleness indicator is **corrected**: it exists, and only its 5-minute threshold is an open product call. The out-of-order ping I would have recorded is already FI-341, so no new FI for it.
- **Ship:** a **driver OTA for runtime 1.0.1** — never 1.0.0. No backend deploy, no customer OTA. The founder publishes it.

---

## 2026-12-26 — FI-351 withdrawn, and two cosmetic digest fixes (`fix/feed-report-fi351`)

A correction PR. The founder caught a wrong finding in #164 the day it merged.

- **FI-351 was not a bug, and the register now says so.** I recorded that a Feed report "reaches nobody at all". It does not: `feedController.alertAdmins()` (`:54`) has emailed both admin addresses on every new post or comment report since #132 (decision 8), and it is reached from `answerReport()` (`:75`), which **both** report routes return through — `reportPost` (`:152`) and `reportComment` (`:165`). Verified in the code before changing anything, on the founder's instruction to check it myself.
- **How the mistake happened, written into the register so it is not repeated.** The alert inventory behind #164 looked only for `alertService.raise()` call sites — a grep for `event: '…'` — so any event with a sender of its own read as "alerts nobody". **Checking whether an event alerts anybody means looking for direct senders too.** The same error had already produced three wrong statements inside #164 itself (`delivery_code_cancelled`, then the four the founder corrected). This time the six WhatsApp-tier events claimed to be silent were each re-checked for a direct sender before the claim was repeated: `order_new_paid`, `driver_reassigned`, `driver_suspended`, `order_stuck_delivered`, `chat_report` and `return_requested` have exactly one `raise()` call site apiece and no sender, so those six stand.
- **The counts that changed.** Six of eleven WhatsApp-tier events are silent, not seven. FI-352 stays at **nine** events not routed through `raise()`, but all nine alert through their own senders — none is silent, which is a simpler statement than the one it replaces. `feed_report` is listed there with its real sender.
- **The digest wording follows the fact.** "Feed reports filed" moved out of `NO INSTANT CHANNEL YET` and into `ALSO WHATSAPP-TIER, but these already email you through their own senders`. A test pins the line's section, so the move cannot silently revert, and asserts the six genuinely-silent ones stay above it. **Nothing about how Feed reports are sent was changed and no `raise()` call site was added.**
- **The budget warning line names its threshold.** It read "the day is past 48 alert emails, with 60 the limit", which restates the count without saying what was crossed. It now reads "Warning: alert emails passed the warning level of 45 today (48 sent, limit 60)", with 45 read from `emailService.ALERT_EMAIL_WARNING_AT` — already exported — rather than written out again, so the two cannot disagree. A test asserts both the constant and the sentence.
- **A dangling test citation fixed.** The `digest_evening` comment in `alertService.js` cited `alertStageA3.test.js`, which does not exist; it now names the real test and its description.
- **Tests.** Unit 121 suites / 2274 tests; integration 31 / 317. One test added, one assertion rewritten; no behaviour changed except the digest's text.

---

## 2026-12-26 — the 19:30 evening digest and the once-a-day claim (`feat/evening-digest`)

Alert centre Stage A PR 3: the code that finally uses v53, and FI-349's fix.

- **The claim is one statement, and the primary key does the work.** `DailyJobRun.claim()` runs `INSERT … ON CONFLICT (job_name, sast_date) DO NOTHING RETURNING sast_date`, so of two racing callers exactly one gets a row back — the 19:30 tick against a restart's catch-up, or two Render instances. `dailyRunService` wraps it with the one business rule: **a claim that fails means the job does not run.** A database error and a table missing after a v53 rollback read the same to the caller, which is why the rollback file warns about exactly that: the digest and the reconciliation alert stop going out rather than crash the cron.
- **Two jobs claim, four deliberately do not.** `wallet-and-refund-reconciliation` (which emailed three times on 24 Dec) and `evening-digest`. The pruning jobs and `morning-release` only delete expired rows or re-apply a transition that is already true, and none of them sends anything, so a restart repeat costs a few queries. That reasoning is now in `cronRunner.js`'s header, which previously claimed "every daily job here is idempotent" as the justification for a behaviour that was about to stop being true.
- **Claim first, then run — with one asymmetry the founder chose.** The digest releases its claim when nothing at all was sent (no recipients, or every send failed), so a restart retries; a **partial** send keeps the claim, because releasing it could deliver a second copy to whoever already had one. The wallet job keeps its claim either way and logs loudly: a run that dies after claiming loses the day, which is bounded because the digest re-checks the wallets itself at 19:30.
- **The bypass is data, not an argument.** `digest_evening` carries `bypassDailyBudget: true` on its `ALERT_EVENTS` entry and the email adapter reads it from the definition, so no call site can ask for a bypass — only the table can grant one, the same principle that already makes that table the only place a channel is decided. A test asserts it is the only entry with the flag.
- **Two time-zone expressions, because the schema has two timestamp kinds.** `orders.created_at`, `payments.created_at`, `drivers.created_at` and `return_requests.created_at` are `timestamp WITHOUT time zone` holding UTC digits; everything else the digest reads is `timestamptz`. A no-zone column must be re-tagged `AT TIME ZONE 'UTC'` *before* being converted to SAST, or the result is two hours out and every order placed after 22:00 SAST lands on the wrong day. Two integration tests write rows at 21:30 and 22:30 UTC and assert they fall on different SAST days; the second fails if the re-tagging is dropped.
- **One money formula, two callers (founder's decision D5).** The wallet-vs-ledger aggregate and its 1-cent tolerance moved from the reconciliation cron into `DriverWallet.findLedgerMismatches()`, byte-identical, so the digest can report "wallets that disagree with their ledger right now" without a second copy. `walletLedgerFormula.test.js` pins the accounting rule: which three entry types move `wallet_balance`, that `pending_*` and `payout_debit_reconcile_required` are excluded on purpose, that every wallet is checked with no `LIMIT`, and that it is read-only.
- **A test I had to correct rather than the code.** I asserted that a 1-cent difference is tolerated. It is not: `Math.abs(100 - 100.01)` is `0.010000000000005` in IEEE-754, which is `> 0.01`, so a nominal 1c difference *is* reported. That is what the cron has always done, the formula moved byte-identically, and the test now pins the real boundary instead of an idealised one. Changing it would change what production reports.
- **A section that cannot be read says so.** Each read is isolated; a failed query prints "could not be read" rather than `0`, and a day with any unreadable section can never print "Quiet day" — a zero that is really a broken query is worse than no digest.
- **Nothing personal, proved mechanically.** The body and every log line are swept for an `@`, a 9-plus-digit number and a UUID. The one URL it may carry is the admin panel.
- **Tests.** Unit 121 suites / 2273 tests; integration 31 / 317; store portal 12 files / 163. New: `dailyRunClaim` (10), `eveningDigest` (17), `walletLedgerFormula` (9), `walletReconciliationOncePerDay` (5), `eveningDigestCounts` integration (18). `walletReconciliation.test.js` needed its pool stub to grant the claim — a real behaviour change, not a workaround. Coverage 64.86% statements / 58.71% branches / 56.99% functions / 65.65% lines, against thresholds of 27/16/12/27.
- **Open afterwards:** FI-352 (nine events alert through their own senders rather than `raise()` — they are not silent), FI-353 (three events nothing timestamps). **FI-351, recorded here as "a Feed report still reaches nobody until 19:30", was wrong and was withdrawn the next day — see the 2026-12-26 clean-up entry above.**

---

## 2026-12-25 — v53, the daily-job marker table (`feat/v53-daily-job-runs`)

FI-349's fix, in two parts: this migration, and the code that uses it (Stage A PR 3). The founder chose **option A** of the three I put up — a small general table rather than a column on `alert_email_budget` or a `catchUpIf: () => false` that would have skipped the digest whenever a deploy spanned 19:30.

- **What the table is.** `public.daily_job_runs` — `job_name text`, `sast_date date`, `ran_at timestamptz DEFAULT now()`, `PRIMARY KEY (job_name, sast_date)`. RLS on, no policies, nothing granted (rule 9), proved inside the apply transaction. `ran_at` is the founder's addition on review: it is not needed by the claim, but it answers "did the digest actually go out, and when?" from one read-only SELECT, which is how it will be checked in production.
- **The primary key IS the mechanism.** A job claims its day with `INSERT … ON CONFLICT (job_name, sast_date) DO NOTHING RETURNING sast_date` — one statement, so exactly one caller gets a row back and everybody else gets none. That holds whether the second caller is a restart's catch-up, a second Render instance, or the 19:30 tick racing the catch-up. No read-then-write race, and no lock held across an email send.
- **Why it was needed (FI-349).** `cronRunner.dueForCatchUp()` filters on `nowMinutes > toMinutes(j.dailyAtSast)` and nothing else: it asks whether a daily job's time has passed today, never whether it already ran today. The catch-up is deliberate and worth keeping — a job must not be skipped because the process was down at its time — so the missing piece was a durable marker. In production on 2026-12-24 the 06:56 wallet/refund reconciliation emailed its mismatch alert again at **13:33** and **19:17** SAST after two deploys: three sends of one daily alert.
- **A mistake I made and the rule that caught it.** My first draft guarded on "the ledger records v52". The rehearsal failed immediately: `v53: v52 (the wallet test-data correction) must be applied first; refusing`. Step D's rehearsal restores a **schema-only** dump in which the ledger is empty, which is exactly what `PROD_MIGRATIONS.md` §4 step 1 warns about — a guard may never depend on data. v52 was data-only, so its only trace *is* a ledger row; there is nothing structural to check, and v51's `alert_email_budget` is the newest schema fact there is. The guard was removed and the reason written where the next person will look.
- **Fingerprints.** BEFORE `053c2128…08d2fb75` — v51's AFTER, which v52 left in place because it changed rows and no structure. AFTER `dfca649b…abe8444a`, derived locally by the §3 procedure, committed as the new baseline (85,436 bytes, 73 tables). The reverse delta applied to the new baseline reproduces the old one byte-for-byte, which is the fingerprints checking each other.
- **The change is exactly three statements**, nothing removed: `CREATE TABLE public.daily_job_runs`, `ADD CONSTRAINT daily_job_runs_pkey PRIMARY KEY (job_name, sast_date)`, `ENABLE ROW LEVEL SECURITY`.
- **Rollback** drops the table and its ledger row, refuses while any later version is in the ledger, and refuses if there is no v53 row. It does **not** refuse on the marker rows: once the claim is live rows always exist, and a rollback that can never run is no rollback. The warning it carries is the real consequence — with the claim code live and the table gone, the claim fails, and the helper treats a failed claim as "do not run", so the digest and the wallet alert stop going out rather than crashing the cron.
- **Deploy order (rule 5):** nothing reads or writes the table until Stage A PR 3 merges, after step E passes. Applying v53 changes nothing about how Flash behaves; rolling it back before that PR also changes nothing.
- **A second guard caught something I had forgotten:** `adminCoverage.test.js` fails any table with no recorded admin-visibility decision. `daily_job_runs` is now recorded as intentionally excluded, with the reason — cron infrastructure, a row says nothing but "this job ran", and deleting one could only cause a duplicate alert.
- **Tests — real numbers, all run locally:**
  - New `tests/integration/dailyJobRunsMigration.test.js`: **12 passed** (shape, rule 9, defaults and NOT NULLs, the at-most-once claim, two concurrent claims, idempotence, wrong sha, wrong shape, the skip rule, the rollback and its two refusals).
  - **Full backend unit suite: 117 suites / 2231 tests, all passed** (2227 before; `migrationFile.test.js` adds four per-file checks for v53).
  - **Full backend integration suite: 30 suites / 299 tests, all passed.** The first run failed one test — the admin-coverage guard above — and was clean after the decision was recorded.
  - **Store portal: 12 files / 163 tests, all passed** (untouched by this PR).
  - **`bash scripts/schema-baseline/schema_check.sh`: PASS**, 0 unaccepted differences, against the new baseline (85,436 bytes, 73 tables); the accepted column-order and 19 production-only settlement statements are unchanged.
- **Also in this PR, comment only:** the stale note in `middleware/cors.js` saying `APP_URL` is the public site is corrected (FI-350). The founder settled it from production evidence — the verification email Resend sent on 2026-12-22 links to `https://api.flashdelivery.co.za/verify-email`, so `APP_URL` is the API host today and the verification and reset links are correct. Both observations were true when made; the value changed in between. No logic depends on it: self-origin is derived from the request precisely so that it cannot.

---

## 2026-12-25 — Stage A PR 2: the silent instant-tier events, and no personal data in an alert (`feat/alert-stage-a2`)

FI-346, mostly closed. The founder's scope: the instant-tier sites only, every call fired without `await` behind a `.catch`, no schema change, no new dependency, no cron change.

- **Six events that alerted nobody now raise.** A driver reassignment off a stuck order, the auto-suspension at five cancellations, an order stuck at `delivered` for over two hours, a chat report, a return **request**, and a **new paid order**. Each one was sitting in a table or a log line until somebody happened to look — the new-paid-order and stuck-at-delivered cases had only the dead `io.to('admin')` room (FI-345) as a "channel".
- **Four senders that already emailed are now routed through `raise()`**: SOS, the stray-payment alert, driver connection lost, and a driver application ready to review. Same recipients, same wording (except the privacy fix below) — `raise()` hands off to the same `sendAdminAlertEmail`. The point is Stage B: WhatsApp gets added in `alertService`, in one place, instead of in four call sites.
- **Ten events, eleven call sites** — the stray-payment alert has two (an unknown order, and a stray charge on a known order).
- **The privacy fix (founder, decision 2).** Exactly what was removed:
  - **The driver-application alert** carried `Driver: <name> (<email address>)`. Gone — the body is now the driver id and the sentence that points at the admin panel, and the `UPDATE drivers ... RETURNING` no longer selects `name, email` at all, because the alert was the only reason they were read.
  - **The SOS alert** carried the **pickup address**, the **dropoff address** and a **Google Maps link built from the driver's live coordinates**. The two addresses are gone. **The maps link came back on the founder's review of #162 (2026-12-25), as the one deliberate exception to the rule, for safety** — in an emergency speed matters more than the rule — together with a **direct link to the alert in the admin panel** (`raise()`'s `link`: in production `https://api.flashdelivery.co.za/admin-panel/resources/sos_alerts/records/<id>/show`, built the same way `paymentReturnUrl()` builds its production address, and **left out entirely outside production** rather than pointing at localhost. My first attempt built it on `APP_URL`; the founder caught it on review — `APP_URL` is the **public site**, as `middleware/cors.js` and `paymentReturnRoutes.js` both record, so that link would have been dead. The admin panel is served by the backend, and the founder confirmed the login page loads at `https://api.flashdelivery.co.za/admin-panel`. No new env var). SOS is the only event allowed to do this, it is written as such in `sosController.js`, in the registry entry in `alertService.js` and in FI-346, and the test pins both halves: what the body must now carry, and the addresses and names that stay out even here. The body is the order number, the order id, the status, which role raised it, the alert id, whether a location was recorded (yes/no, never the coordinates), and "acknowledge it in the admin panel". Both addresses and the exact position are one click away on the alert's own page in the panel.
  - **Driver connection lost** and **stray payment** were already clean (order number and id, status, driver id, amount, Paystack reference) — nothing was removed from either.
  - **The new bodies exclude the free-text `reason`** on both the chat report and the return request. A reporter or a customer types anything into those: a name, a phone number, quoted chat. The alert says a report exists and where to read it.
- **A test that pins all of this mechanically**, because a human reading a diff will not catch it: `tests/unit/alertStageA2.test.js` reads every `raise({ ... })` block out of the seven source files, strips the comments, and fails on a read of `name`, `email`, `phone`, `address`, `lat`, `lng`, `reason`, `comment`, `message_text` or `chat`. Two reads are allowed, each named in an explicit list with its reason (a null check on the SOS coordinates that chooses between two fixed sentences; an internal enum indexing a table of fixed English titles in the charge service) — anything new has to be added to that list deliberately, in review. It also proves every event key used in `src/` exists in `ALERT_EVENTS` (a typo only warns at runtime, on a path nobody watches) and that the SOS controller still answers 201 when the alert throws.
- **The one regression this PR could have caused, caught while building it.** `driver_connection_lost` and `driver_documents_submitted` sat in the registry's WhatsApp tier with `channels: []`. Routing two **working** email alerts through `raise()` while that stood would have silenced both. They were moved into an email-tier block, and a test now fails if either loses its email channel again.
- **The dead `io.to('admin')` emits were left in place** (decision 3), each with a one-line comment pointing at FI-345. The SOS emit's payload still contains both addresses; it reaches nobody, because the admin panel has no socket client, and removing it is a separate decision about the panel's future.
- **At most once per event, by construction, not by a new flag** (that was the scope rule): the suspension sets `status = 'suspended'` and a suspended driver cannot reach that cron again; the reassignment requeues the order out of the two statuses the query selects; stuck-at-delivered sets `stuck_delivery_flagged_at` and the query requires it to be NULL; `return_requests` has `UNIQUE(order_id)`; `markReadyForPickup` is the state machine's one guarded entry into `waiting_for_driver`, for both the card and the cash path.
- **The return request raises after the transaction commits**, not inside it, so a rolled-back request is never announced.
- **Three existing test files had to change, and each change is the behaviour change, not a workaround.** `adminAlertEmails.test.js` asserted the driver-application body contained `Driver: <b>Thandi</b> (t@example.test)` — that line is the thing this PR removes, so it now asserts the body carries `Driver ID: d1` and contains no name and no `@`; its stub of the UPDATE returns the id alone, like the query does. `unrecordedCharges.test.js` and `unpaidStockHold.test.js` asserted `sendPaymentAlertEmail` for the stray-charge alerts, which now go through `raise()`; both mock `alertService` and assert the `payment_stray` event and its body instead. No assertion was weakened: each one still proves an admin is alerted, with the same content.
- **Files changed:** `server.js` (three new raises, the connection-lost raise, `o.order_number` added to the reassignment SELECT, two FI-345 comments), `controllers/sosController.js`, `controllers/driverController.js` (and its narrowed `RETURNING`), `controllers/webhookController.js` (an FI-345 comment only), `models/ChatReport.js`, `models/Return.js`, `services/orderChargeService.js`, `services/orderStateMachineService.js`, `services/alertService.js` (the two routed events moved to the email tier), `services/emailService.js` (a comment marking `sendSosAlertEmail` as no longer the SOS path, and warning not to rewire it with address or location arguments), `tests/unit/alertStageA2.test.js` (new), the three test files above, and `FOUND_ISSUES.md` (FI-346 updated, FI-349 added, and the FI-346/FI-347 table rows un-joined — they were on one line since PR 1, so FI-347 was not rendering as its own row).
- **FI-349 recorded, not fixed** (the founder's own observation): every daily SAST cron re-runs on each restart. `cronRunner.dueForCatchUp()` asks whether the job's time has passed today, never whether it already ran today — which is why the 06:56 wallet reconciliation emailed again at 13:33 and 19:17 SAST on 24 December, after two deploys. **PR 3's digest must be at-most-once per SAST day even across restarts**; where the marker lives is a founder decision (a schema change through steps A–E, or a reuse of an existing row), not something to settle inside an alert PR.
- **Tests — real numbers, all run locally:**
  - New `tests/unit/alertStageA2.test.js`: **19 passed** (16 before the SOS exception was added).
  - **Full backend unit suite: 117 suites / 2223 tests, all passed** (was 116 / 2207).
  - **Full backend integration suite: 29 suites / 288 tests, all passed.** The first run failed 3 tests in `tests/integration/unpaidStockHold.test.js` for the same reason as the two unit files — its `alertsFor()` helper counted `sendPaymentAlertEmail` calls — and now counts `payment_stray` raises instead. Re-run clean.
  - **Store portal: 12 files / 163 tests, all passed** (untouched by this PR).
  - Not verified: nothing in this PR can be confirmed against production from here. Whether an alert email actually arrives for each newly wired event is only provable after deploy, by the founder, from the inbox.
- **Risks.** The six new events have no channel yet (`channels: []`), so they are recorded and logged, not sent — if the founder expects email from them today, that is the surprise, and PR 3's digest is where they surface. Six more raise sites means six more candidates for the 60-a-day email budget once Stage B gives them a channel. `order_new_paid` fires on **every** paid order, which is the highest-volume site in the set; it is silent today, and giving it a channel without a cap would be the one change to think about twice. The SOS body no longer tells an admin where anybody is — that is deliberate, and it costs a click in the admin panel in the worst moment, which the founder decided knowingly.
- **Open:** Stage A PR 3 — the 19:30 SAST digest. It must read `emailService.alertEmailBudgetToday()`, pass `bypassDailyBudget: true`, count the seven digest-tier events with read-only queries over the day's rows, and send **at most once per SAST day across restarts** (FI-349). Stage B (WhatsApp) still waits on the founder's Meta setup.

---

## 2026-12-24 — the alert-email budget now survives a restart (`feat/alert-budget-persist`)

FI-347, closed. v51 and v52 were applied to production and verified earlier the same evening (step E records on #159 and #160), so `public.alert_email_budget` exists in production and the counter can move into it.

- **What was wrong.** The 60-a-day alert-email guard from #158 kept its count in one module-level object in `emailService.js`. Every deploy, Render sleep or crash reset `sent` to 0, so on a day that had already spent the budget a mid-day deploy handed out the whole allowance again — and the 40 sends reserved for customer and store transactional email (verification, password reset, welcome) were not actually reserved. The file said so in its own comment block rather than hiding it; that block is now replaced with what the code really does.
- **Reserve-then-release** (the founder's choice between the two designs I put up). `reserveAlertEmailSlot()` claims a slot in ONE atomic upsert **before** the send and returns the new totals. Over budget → the slot is handed straight back and recorded as `suppressed`. The send itself fails → the slot is released with no suppressed bump, because only successful sends are counted. A different `sast_date` **is** the daily reset, inside the same statement, so there is no midnight job and no read-then-write race at the rollover.
- **Why that mattered more than the simpler option:** two instances cannot both take the last slot. Proved against real Postgres with ten concurrent reservations against four slots — exactly four allowed, `sent` 4, `suppressed` 6, nothing negative. The simpler read-then-send design would have let both read 59 and both send.
- **The in-memory counter did not go away: it is the fallback** (founder's conditions 1 and 3). A database error, a 2-second timeout or a missing table (a developer database that has not run v51) all fall back to the in-memory decision, which is exactly the guard's pre-v51 behaviour, and the fallback is logged once per process per day **per reason class** (`error` / `timeout` / `missing table`) with the Postgres text passed through `redactEmails()` first. `alertEmailBudgetToday()` returns `source: 'memory'` and `fellBackToday`, so PR 3's digest can say the counter fell back today even if the database recovered by 19:30. **A database problem can never block a send**; the only thing that refuses one is a count that genuinely reached the limit.
- **A hung server is bounded.** The pool's `connectionTimeoutMillis` only covers getting a connection, so each statement is wrapped in a 2-second race. If the reservation then answers afterwards, **the slot stays counted and is deliberately not corrected** (founder's condition 2): nobody can know whether the server applied it, and over-counting by one protects the transactional remainder, which is the whole point of the budget. Said so in a comment at the branch.
- **Transactional email is still exempt structurally** (condition 3). The guard lives only in `sendPerRecipient`; verification, password resets and the store welcome call `sendEmail()` directly and are not in its code path at all. The test that proves three transactional sends still go out after the alert budget is spent is unchanged and still passes.
- **A real bug the full suite caught, before any of this ran in anger.** Two admin-alert suites stub the pool so that EVERY query answers with admin rows. Reading `sent` off such a row gave `undefined`, which compared as over budget — and silently stopped every alert. An answer that is not a counted row is now treated as a database problem (fall back and send), not as a verdict, and that rule has its own test. Without the full-suite run this would have shipped.
- **Files changed:** `emailService.js` (the four statements, the reserve/release helpers, the fallback logging, the 2 s race, `alertEmailBudgetToday()`, and the rewritten comment block), `alertService.js` (the digest rule now points PR 3 at `alertEmailBudgetToday`), `tests/unit/alertEmailBudget.test.js` (+17 tests; the existing 20 now deliberately exercise the fallback path, which is stated in its header), `tests/integration/alertEmailBudgetPersistence.test.js` (new, 11 tests), `FOUND_ISSUES.md` (FI-347 → fixed), `PROD_MIGRATIONS.md` (§9: v51 and v52 recorded as applied, from the founder's step E records).
- **Tests — real numbers, all run locally:**
  - `tests/unit/alertEmailBudget.test.js`: **37 passed** (was 20).
  - New `tests/integration/alertEmailBudgetPersistence.test.js`: **11 passed**, against the real table.
  - **Full backend unit suite: 116 suites / 2207 tests, all passed** (was 116 / 2190). The run before the malformed-row fix failed 2 suites / 23 tests — the bug above, not a test problem.
  - **Full backend integration suite: 29 suites / 288 tests, all passed** (was 28 / 277).
  - **Store portal: 12 files / 163 tests, all passed** (untouched by this PR).
- **How to confirm it in production after deploy** (read-only, in the Supabase SQL editor):
  `SELECT sast_date, sent, suppressed, updated_at FROM public.alert_email_budget;`
  One row, `sast_date` = today in SAST, `sent` matching the day's alert emails, `updated_at` moving as alerts go out. No row yet means no alert email has gone out since midnight SAST, which is also the correct answer.
- **Risks:** every alert-email recipient now costs one small upsert, and a database outage adds up to 2 s per recipient before the fallback takes over (bounded, and alerts are already fired without `await`). A crash between reserving and sending leaks one count. The suppressed total is now more honest than it was, so days that quietly over-sent in the past will start showing the guard tripping.
- **Open:** Stage A PR 2 (the remaining silent events that need no flag), then PR 3 (the 19:30 SAST digest, which reads `alertEmailBudgetToday()`).

---

## 2026-12-24 — v52 (data-only) and the `-- data-only: yes` tooling mode (`feat/v52-wallet-correction`)

The founder approved the data-only mode on 2026-12-24 with five conditions, and asked for the tooling change, FI-348 and v52 in **one** PR. All five are met.

- **Why a new mode at all (FI-348).** v52 corrects **rows** and no schema, so BEFORE == AFTER — and two of our own guards refuse exactly that: `migrationFile.test.js` asserted `BEFORE != AFTER` for every file, and `D-Apply.ps1` check 5 calls `schema_delta.py same-delta`, whose `same_delta()` ends `return 0 if (ok and (aa or ar)) else 1`, so an *empty* delta exits 1 on purpose. That `(aa or ar)` term is what stops a schema migration which silently did nothing from passing as if it had worked, so it was not touched. **`schema_delta.py` is unchanged**: an `equal` mode already existed; only `D-Apply.ps1` had to call it.
- **The mode cannot be abused** (condition 1 and 4). Only the exact header `-- data-only: yes` turns it on; `Yes`, `YES`, `true`, `no` and `1` are hard errors rather than "not data-only", so a typo can never move a file quietly between the two rule sets. `Get-FlashMigration` enforces the pairing **both ways**: a data-only file must declare BEFORE == AFTER, and every other file must declare BEFORE != AFTER. So a schema-changing file that wore the header to escape the delta check would also have to claim its schema does not move — and step D then proves on a real copy that it did. The same pairing is asserted in `migrationFile.test.js` for every file in the repo.
- **Step D lost nothing** (condition 2). Checks 1–4, 6 and 7 are byte-identical for both kinds of file: step A less than 12 h old, the verified backup from B/C less than 24 h old, the second-review link, the PR sha, the production re-check immediately before applying, and both typed confirmations (`OUTSIDE WINDOW`, `APPLY vNN`). Only check 5 branches, and for a data-only file it asserts `equal` on **both** sides — the rehearsal shows the apply moved no schema on the local copy, and the header's BEFORE and AFTER describe the same schema. Three of the new tests read `D-Apply.ps1` itself and prove that none of those other requirements moved inside the new branch.
- **It says so out loud** (condition 3). Before both confirmations step D prints `DATA-ONLY migration: schema must stay unchanged` and `It changes ROWS, not structure. Step E must report the same fingerprint it reports now.`
- **What v52 actually does.** Driver `4f8c…8e32` did five **cash test** deliveries on 2026-08-01/02 and one **real card** delivery on 2026-12-20. The wallet still carries the test effects: `147.45 / 202.50 / 47.50 / 2` becomes `135.00 / 0.00 / 0.00 / 0`, and the 11 `driver_wallet_ledger` rows plus 2 `driver_commission_debts` rows on the five test orders are deleted. **The R135.00 is real money** — the released payout for the real order — so its two ledger rows are captured by id before the deletes and asserted unchanged after; the wallet then equals its ledger exactly. No orders, users or stores are deleted (that clean-up is a separate, later plan) and `commission_blocked` is left alone.
- **Payment safety, as asked.** Before any delete it refuses unless all five test orders are `payment_method = 'cash'`, none carries a `paystack_reference`, and none has a `payments` row whose provider is paystack and whose status is settled. Any other Paystack row on them raises a NOTICE and does not block — proved both ways in the rehearsal (step 6b: a FAILED Paystack attempt is a notice and the correction still runs).
- **The two oddities are written down, not silently absorbed.** The R20.00 wallet-vs-ledger gap is a −22.50 cash commission collected on 2026-08-02 that was never ledgered **plus R2.50 that nothing in the schema explains**, and `cash_commission_debt 47.50` exceeds the single outstanding 45.00 debt row by that same R2.50. Whether that came from a direct database edit or a cascaded-away debt row **I could not verify**; the file says so in its own header.
- **The rollback restores the four numbers and both debt rows and deliberately does NOT re-create the 11 ledger rows** — their ids and timestamps are gone, and a fabricated history is harder to reason about later than a known gap. It says to restore step B's backup instead, and refuses unless the state is exactly what v52 leaves.
- **Rehearsed against a copy with the measured rows** (condition 5): `scripts/schema-baseline/v52_rehearsal.sh`, developer-only, `postgres:17.12`, `--network none`, following the `v46_rehearsal.sh` precedent. Step D's own `rehearse.sh` restores a **schema-only** dump where every table is empty, so v52 early-returns there — that proves the schema does not move and nothing else.
- **Files changed:** `v52_wallet_test_data_correction.sql` and its rollback (new), `SHA256SUMS` (+2 lines, two-space form), `migrate.js` (`migrateV52`, `pool.end()` moved onto it), `migrationFile.js` (`parseHeader` returns `dataOnly`), `FlashMigration.psm1` (the header check and the two-way pairing), `D-Apply.ps1` (check 5's data-only branch and the notice), `migrationFile.test.js` (the pairing assertion plus 13 new contract tests), `walletTestDataCorrection.test.js` and `v52_rehearsal.sh` (new), the `LATER` lists in `returnsPolicy.test.js`, `productComingSoonMigration.test.js`, `feedStorePostsMigration.test.js` and now `alertEmailBudgetMigration.test.js` (v51's rollback refuses while v52 is recorded — the same one-line convention), `FOUND_ISSUES.md` (FI-348 → fixed), `PROD_MIGRATIONS.md` (§3 data-only subsection, §4 note, §9 v51/v52 rows and the v52 details block).
- **Tests — real numbers, all run locally:**
  - `scripts/schema-baseline/v52_rehearsal.sh`: **V52 REHEARSAL PASSED**. Apply moved the wallet `147.45/202.50/47.50/2 -> 135.00 / 0.00 / 0.00 / 0`; 11 ledger and 2 debt rows gone; the real order's two rows byte-identical; wallet == ledger; all 6 orders still present; `commission_blocked` unchanged. A re-apply reported "already corrected" with a byte-identical dump. A wrong `file_sha` was refused. The rollback restored `147.45 / 202.50 / 47.50 / 2` and both debt rows; a second rollback was refused. **All 13 before-state refusals passed with the database byte-identical around each refused apply** (one-cent wallet, wrong `unpaid_cash_deliveries`, a missing test ledger row, an extra `payout_debit`, a changed debt amount, the real order's 135.00 changed, a debt row on the real card order, a test order marked `card`, a `paystack_reference`, a settled `paystack`/`paid` payment, `Paystack`/`SUCCESS`, a missing test order, a missing real order).
  - New `tests/integration/walletTestDataCorrection.test.js`: **6 passed** (no-driver no-op, the skip/refuse rule, the rollback, the measured rows ending at 135.00/0/0/0 inside one transaction that is always rolled back, a before-state refusal, and three payment-safety refusals).
  - `tests/unit/migrationFile.test.js`: **116 passed** (was 103; the new block drives the real `Get-FlashMigration` against a throwaway fixture tree under Windows PowerShell and proves all five near-miss header values and both pairing refusals).
  - **Full backend unit suite: 116 suites / 2190 tests, all passed** (was 116 / 2173).
  - **Full backend integration suite: 28 suites / 277 tests, all passed** (was 27 / 271). The first run failed 4 suites / 9 tests — exactly the known `LATER`-list convention, because v51's and the earlier rollbacks refuse while v52 is recorded. Fixed by the one-line addition to each list, plus giving v51's own suite the same mechanism; re-run clean.
  - **Store portal: 12 files / 163 tests, all passed** (untouched by this PR).
- **Not run, and why:** `scripts/schema-baseline/schema_check.sh`. It starts a throwaway Postgres container, and **C: is at 8.7 GB free — under the 10 GB line the founder set**, so it is held pending the founder's call on pruning Docker (671 MB of unused images, 127 unused volumes). CI does not run this check either, so it is a real, stated gap; v52 is data-only, so a fresh database built by `migrate.js` reaches the same schema as before by construction (it early-returns with a NOTICE when the driver does not exist, which the new integration test proves directly).
- **Risks:** v52 writes nothing at all on any database that does not hold that exact before-state, so a mis-targeted run is a no-op rather than damage; the only lock it takes is `SELECT ... FOR UPDATE` on one `driver_wallets` row. The tooling change touches production scripts, which is why every other check is pinned by a test that reads the script. The remaining risk is **order**: v51 is applied first, as its own A–E run, then v52 as a second run, both outside 06:45–19:45.
- **Open:** the founder's review, then the second review, then the two A–E runs; then Stage A PR 2 and PR 3.

---

## 2026-12-24 — v51: the alert-email budget table (`feat/v51-alert-email-budget`)

The first item of the standalone SQL plan the founder approved on 2026-12-24. **One new table, nothing else.** The founder applies it through steps A–E after this PR merges, before the Stage A PR that moves the counter into it.

- **What is in it, and what deliberately is not.** `public.alert_email_budget` holds the SAST date plus the day's `sent` and `suppressed` counts, so the 60-a-day alert-email guard added in #158 survives a restart (FI-347). The plan's de-duplication flag columns for events #7, #11, #19 and #21 are **not** here: the founder accepted the argument that none of those events can fire twice (a state transition leaves the scan's status set and refreshes `updated_at`; #19 and #21 are one-off inline user actions; `return_requests` already has `UNIQUE(order_id)`), so a flag column would be dead weight. That reasoning stays written in `alertService.js` and `orderStateMachineService.js`.
- **`id boolean PRIMARY KEY DEFAULT true CHECK (id)`** makes a second row impossible: `true` collides with the primary key, and `false` is refused by the CHECK. No code can ever pick the wrong row, and two instances cannot keep separate counters. `sast_date` is a `date`, not a timestamp, so the reset point cannot drift with the server's time zone. `sent` and `suppressed` cannot go negative. RLS on, no policies, nothing granted to `anon`/`authenticated` (rule 9), proved inside the transaction.
- **Fingerprints, derived the documented way** (`docs/PROD_MIGRATIONS.md` §4 step 3), all in throwaway `--network none` containers: committed baseline → `baseline_to_restorable.py` → a local prod-shaped database → apply → dump → `normalize_schema.py --baseline` → `schema_delta.py apply` → the new baseline. BEFORE `a34e3f32…2d4224e0` (v50's AFTER, unchanged), AFTER `053c2128…08d2fb75` (85,103 bytes, 72 tables). The change is exactly **3 added statements, 0 removed**: the `CREATE TABLE`, its `PRIMARY KEY`, and `ENABLE ROW LEVEL SECURITY`.
- **The rehearsal, run twice** (the second time against the exact committed bytes, file sha `7811c23b…32b03b41`): apply leaves 0 rows with RLS on and one ledger row; the table refuses a second row either way, a negative count and a NULL `id`/`sast_date`; a re-apply leaves the full dump byte-identical; a wrong `file_sha` is refused and changes nothing; the rollback restores the starting normalized schema exactly and a second rollback is refused; and the guards refuse without v50, without v43, and when a table of another shape already exists.
- **A–E check the founder asked for, and a blocker found (FI-348).** `A-ReadOnlyChecks.ps1`, `E-Verify.ps1`, `Get-FlashMigration` and `rehearse.sh` all accept a **data-only** migration such as the planned v52. Two guards do not: `migrationFile.test.js` asserts `BEFORE != AFTER` for every file, and `D-Apply.ps1`'s `same-delta` check treats an empty delta as a failure (`return 0 if (ok and (aa or ar)) else 1` — a deliberate protection against a migration that silently did nothing). **Nothing was changed**: both are production tooling and the founder's instruction was to report first. **v52 is therefore not in this PR**; v51 needs none of it.
- **Files changed:** `v51_alert_email_budget.sql` and its rollback (new), `SHA256SUMS` (+2 lines), `migrate.js` (`migrateV51`, and `pool.end()` moved onto it), `adminCoverage.js` (the table's exclusion decision), `production_schema_baseline.sql` (the new baseline), `alertEmailBudgetMigration.test.js` (new), the `LATER` lists in `returnsPolicy.test.js`, `productComingSoonMigration.test.js` and `feedStorePostsMigration.test.js` (each earlier migration's rollback refuses while a later one is recorded, so v51 has to be rolled back first — the same one-line convention v50 introduced), `FOUND_ISSUES.md` (FI-347, FI-348), `PROD_MIGRATIONS.md` (§9 row).
- **Two of my own mistakes, caught before the PR:** the regenerated `SHA256SUMS` used `sha256sum`'s binary-mode ` *` separator instead of the committed two-space form, which rewrote all 18 existing lines and broke the v49 test that reads the file (fixed: the diff is now exactly the 2 new lines); and the new test compared the row's `updated_at` with the **host** clock, which flaked against the container's — it now compares against the database's own `now()`.
- **Tests — real numbers, all run locally:**
  - New `tests/integration/alertEmailBudgetMigration.test.js`: **9 passed**.
  - `tests/unit/migrationFile.test.js`: **103 passed** (the contract tests accept v51's header, chain and checksums).
  - **Full backend unit suite: 116 suites / 2173 tests, all passed** (was 116 / 2169).
  - **Full backend integration suite: 27 suites / 271 tests, all passed** (was 26 / 262).
  - **Store portal: 12 files / 163 tests, all passed** (unchanged by this PR).
  - `scripts/schema-baseline/schema_check.sh`: **PASS**, 0 unaccepted differences against the new baseline.
- **Risks:** applying v51 changes nothing about how Flash behaves, because no code reads or writes the table yet; the only lock it takes is on the table it creates. The real risk is **deploy order** — the Stage A PR that moves the counter must not merge before step E passes, or alert email would hit a missing table. Stated in the file, the rollback and the PR body.
- **Open:** FI-348 (the founder's call on the data-only guards), then v52, then Stage A PR 2 and PR 3.

---

## 2026-12-24 — Founder alert centre, Stage A PR 1 (`feat/alert-service-stage-a1`)

The first build step of the alert-centre plan the founder approved on 2026-12-24. **Email only. No WhatsApp, no schema change, no new dependency, no change to any existing alert's wording or recipients.**

- **What the inventory found**, from reading every alert call site rather than the docs: **eleven events alerted nobody at all** and four more alerted only `io.to('admin')` — a socket room nothing is connected to, because `src/adminPanel.js` has no socket client (`grep -c "socket.io"` returns `0`). Recorded as **FI-345** and **FI-346**. The two worst were an order auto-cancelled **and refunded** because no driver was available, which told nobody, and a wallet/ledger mismatch only Sentry ever saw.
- **`src/services/alertService.js` (new)** — one `raise({ event, title, lines, link })` entry point and an `ALERT_EVENTS` registry holding the approved event→tier→channel table as data. A call site says *what* happened; this file decides *where* it goes, so Stage B is one adapter plus `'whatsapp'` in channel lists, with no call-site changes. It never rejects, isolates channels from each other, and logs by event key, channel and recipient index — never an address. Events that are WhatsApp-tier have `channels: []` for now: raising one is recorded and skipped, not an error, so PR 2 can wire call sites before the channel exists.
- **The daily alert-email budget**, in `sendPerRecipient` and nowhere else. That is the only function both the admin alerts and the store alert pass through (and the digest will too), while everything transactional — email verification, customer and driver password resets, store welcome, store password reset, payout-destination-changed — calls `sendEmail()` **directly** and is therefore exempt *structurally*, not by a flag anybody could set wrong. Real Resend figures behind this: the account is on the free plan (100/day, 3,000/month, **2/100 used on 2026-12-24**), and at 50 orders/day the store new-order alert alone is 100 sends — the whole daily cap — which would start failing password resets.
  - Counts **successful** sends only (a rejection costs no quota) and is checked **per recipient**, so an alert starting at 59 sends one and suppresses the rest instead of overshooting by the whole fan-out.
  - Over budget is **not** a failure and does not throw: the "all recipients failed" throw still fires only when every recipient was actually attempted and all failed, which is the contract the seven admin-alert callers were written against.
  - `ALERT_EMAIL_DAILY_LIMIT` (optional, default 60; an invalid value is ignored with a warning that does not print it), documented in `.env.example`. Warning at 45, logged once. The block is logged once per day, not once per suppressed alert.
  - `alertEmailBudget()` is what the 19:30 digest will read. **The digest must pass `bypassDailyBudget: true`** (founder's answer 4) — it counts towards the day's total but is never blocked, because it is how the founder finds out the budget tripped. That rule is written into `alertService` now so PR 3 follows it.
  - **Known limit, stated not hidden:** the counter is in memory, so a deploy resets it; on a day that already hit the limit a mid-day deploy can let alert email run past it. Persisting it is a one-row table, queued for the standalone SQL plan with the de-duplication flags (founder, 2026-12-24).
- **Event #6 wired** — `cancelNoDriverOrders` now raises `order_no_driver_cancelled` after the commit and the refund attempt, **not awaited**, behind a `.catch` net (the FI-313 pattern). It is the one place that knows whether Paystack **accepted** the refund, so the alert distinguishes money returned from money still owed. `order_number` was added to that function's SELECT so the alert carries the order number rather than a UUID. **No de-duplication flag is needed and the argument is written into the code** (founder's answer 5): the query selects only `status = 'waiting_for_driver'` and the branch moves the order to `cancelled`, which is terminal in `ALLOWED_TRANSITIONS`, so the row can never be selected twice — the same argument that let FI-313 ship with no flag.
- **Event #16 wired** — the daily wallet/refund reconciliation job now raises **one combined alert per run** (founder's answer 3) when mismatches exist, carrying the count and the total rand difference and **no driver id or name**. The existing per-driver `Sentry.captureException` is untouched. A daily reminder while unresolved; never one email per driver.
- **`sastDateKey()` added to `cronRunner`** so there is one notion of "what day is it in South Africa" rather than a second offset constant drifting out of step. `cronRunner` has no requires of its own, so importing it into `emailService` adds nothing to the load path.
- **A bug my own tests caught before it ever ran:** the guard first added the *remaining* recipient count on every suppressed iteration instead of one each, so a two-recipient alert reported 3 suppressed. Fixed, and the test that caught it is named in the code comment.
- **Tests — real numbers, all run locally:**
  - New `tests/unit/alertEmailBudget.test.js` (**20**): the default and overrides, an invalid value ignored without printing it, the block, per-recipient checking, successes-only counting, the once-per-day log lines, the SAST rollover, the digest bypass, and — the one that matters most — **three transactional sends still going out after the alert budget is spent, without consuming it**.
  - New `tests/unit/alertService.test.js` (**19**): the registry's shape, that no event routes to a channel with no adapter, the email hand-off, the unwired-channel path logged once per event, an unknown event key, that `raise()` never rejects (channel throwing, bad arguments), redaction of a provider error quoting an address, no `@` in any log line, and five source-level checks of the `server.js` reconciliation wiring.
  - New `tests/unit/noDriverCancelAlert.test.js` (**10**): one alert per cancelled order, the content, refund accepted vs still owed, the cash case, no personal data, an alert failure not failing the cancellation, the cancellation **returning before the alert resolves**, a racing actor raising nothing, and the no-flag argument being present in the code.
  - **Full backend unit suite: 116 suites / 2169 tests, all passed** (was 113 / 2120).
  - **Full backend integration suite: 26 suites / 262 tests, all passed.**
  - **Full store-portal suite: unchanged by this PR; run and reported in the PR body.**
- **Risks:** the guard sits in the path of every existing alert, so a miscount would stop alerts — mitigated by counting successes only, logging the block, and exposing the count. `alertService` is ahead of its wiring until PRs 2 and 3.
- **Not verified from here:** that a real alert email lands in a real inbox, and that the budget behaves across a Render restart — both need the deployment, which is the founder's to run.

---

## 2026-12-24 — Store-alert concurrency test + flaky ledger ordering (`test/concurrency-and-ledger-order`, FI-344)

Test-only. No production code, no schema, no dependency.

- **Where it came from:** the founder asked for a one-off LOCAL performance check of the FI-313 store alert — three paid orders for one store moved to `pending_store_acceptance` at the same time, with the email sender slowed to ~500 ms a send. Real numbers from that check, on the local Docker Postgres with `global.fetch` stubbed (no Resend, no production):
  - instant-sender control: **53 / 55 / 65 ms** per transition, three concurrent in **65 ms**
  - 500 ms-per-send sender: **62 / 74 / 58 ms**, three concurrent in **74 ms** — a **9 ms** slowdown for 3 s of added email work
  - at the moment the transitions returned, **0 of the 6 sends had completed and the first Resend call had not even started**; all 6 landed **1118 ms** later
  - **0 non-Resend fetches were delayed** — the delay was applied only to `api.resend.com`, so the figures are about the store alert and nothing else
  - with one recipient failing: **3 sends to the working address** (one per order) and 3 still attempted to the failing one; all three orders committed
- **An earlier version of that check was wrong, and the record matters.** It first asserted an absolute budget ("a transition returns in under 250 ms") and failed at 1136 ms. The diagnostics showed the first Resend call had not started until 1591 ms in — *after* every transition had returned — with zero non-Resend fetches delayed. The 1.1–2.4 s was cold-start database and pool time on this laptop, not email. It also, in its first form, stubbed **every** `fetch`, which applied the 500 ms delay to the push-notification call inside the awaited `notifyOrderStatusChange`, and measured 1382 ms. Both were faults in the measurement, not in the alert.
- **What was committed, and what was not.** The wall-clock version is **not** committed: on one laptop the same workload measured 65 ms warm and 2.4 s cold, so a timing assertion would be a CI flake waiting to happen, and the non-blocking property is already pinned deterministically by "updateOrderStatus returns before a slow email send finishes" in `tests/unit/orderStateMachine.test.js`. What is committed is the part nothing else covered — **concurrency**: new `backend/tests/integration/storeAlertConcurrency.test.js` (**2** tests, instant sender, no timing assertions), three orders at once producing exactly 6 sends with one address each, every `(order, recipient)` pair exactly once, each email's accept-by matching that order's **own** `updated_at + 15 min` (a shared-clock deadline would show up here and nowhere else), no personal data, order rows correct, no extra send after a 1.5 s settle; plus the one-recipient-failing case under concurrency, which is the shape of the 2026-12-23 incident. `owner_email` is left NULL, as it is for Flash Closet in production, so both recipients come from `store_users`.
- **FI-344 fixed, with a corrected root cause.** `cardDeliveryCode.test.js`'s `ledgerFor` read `... ORDER BY created_at`. The original failure output shows the two rows came back **reversed** — `available_credit` / `delivery_completed_release` first — with the same amounts and the same count, so it was row order, not a double release. `created_at` defaults to `NOW()`, the **transaction** timestamp: rows written in one transaction tie, and under load a tie or a clock adjustment can return either first. The tiebreaker first suggested in FOUND_ISSUES, `, id`, would **not** have fixed it — `id` is a random UUID with no insertion order. The query now orders by the entry's place in the payout lifecycle (`pending_credit` before `available_credit`), then `created_at`, `note`, `amount`, which is deterministic and states what the assertions actually mean. No other test file orders this table.
- **Tests — real numbers, all run locally against the Docker Postgres:**
  - **Full backend integration suite run twice: 26 suites / 262 tests, all passed both times** (115 s, then 156 s). The baseline before this branch was 25 / 260.
  - `storeAlertConcurrency.test.js` 2/2; `cardDeliveryCode.test.js` 12/12 inside both full runs.
  - Test database checked clean after both runs: `stores`, `store_users`, `orders`, `users` tagged rows all 0, no orphan `order_items`.
- **Risks:** low. Two test files and two docs. The new file adds ~8 s to the integration suite. The ledger ordering is a test-side `ORDER BY`; production reads of that table are untouched.
- **Not verified from here:** that CI sees the same stability — two green local runs are evidence, not proof, for an ordering fault that appeared once in roughly a dozen runs.

---

## 2026-12-23 — Store new-order alert (`feat/store-new-order-alert`, FI-313 / Stage 0.3)
- **Why now:** a real paid order, FLASH-MY02CFKQ-60AD (R400, Flash Closet), auto-cancelled and refunded on 2026-12-23 because nobody saw it in the portal before the acceptance timeout. The admin "Action needed" and "Missed order" emails were suppressed by Resend as well (one admin address is on the bounce list; the founder is handling that, Resend settings untouched here).
- **Root cause:** the §2.12 audit built three tiers of alert for the `pending_store_acceptance` transition and aimed **every one of them at admins** — the `fleet_alert` socket event goes to the `admin` room, and the 5-minute escalation email goes to `getAdminEmails()`. `emailService.js` had exactly three store-facing emails (password reset, welcome, payout-destination-changed) and **no new-order email at any tier**. So "the store saw the order" depended entirely on a human having the portal open.
- **Two things found while reading, both recorded rather than assumed:**
  - **FI-342 — the store portal's real-time socket has never worked.** `useStoreSocket` connects with a store token; the handshake verifies against `JWT_SECRET` only and store tokens are signed with `STORE_JWT_SECRET` (no fallback), so every connection is rejected as `Invalid token`. Even if it connected it joins `${role}:${id}`, never a store room, and nothing in the backend emits to a store room at all (`socketServer.js` does not contain the word "store"). The portal's only live mechanism is the 20 s / 60 s poll. **Recorded only** — fixing it changes authentication, so it waits for the founder's approval in its own PR.
  - **The overnight release raised no admin alert.** `server.js`'s `scheduled_for_morning → pending_store_acceptance` was the one path into that state that never called `notifyAdminNewOrderPendingAcceptance`, and an overnight order is the likeliest of all to be missed. Added here, with a test.
- **Exact timings in the code**, for the record: acceptance escalation email (admins) **5 min**, cron every 5 min; acceptance auto-cancel + refund **15 min**, cron **every 15 min**; preparing escalation **20 min**; preparing auto-cancel **30 min**. Because the acceptance threshold equals its cron's cadence, an order really survives **15–30 minutes** — recorded as **FI-343**. Both the email and the portal show the conservative 15 so they can only under-promise. The cadence is deliberately unchanged (founder).
- **No schema change, no migration, no new dependency.** `ALLOWED_TRANSITIONS` lets `pending_store_acceptance` be entered only from `paid` and `scheduled_for_morning`, and it exits to `preparing` or `cancelled`, neither of which leads back — so the alert fires **at most once per order** by construction, needing no idempotency flag. The deadline comes from the existing `orders.updated_at`.
- **Where the hook lives and why:** in `updateOrderStatus`'s post-COMMIT block, beside the existing `if (targetState === 'completed') notifyReturnAwaitingReview(...)`, rather than at each of the four or five call sites — the call-site approach is how the admin alert was done and it had already missed one. The one caller that passes `externalClient` (`paymentController.cashOnDelivery`) fires it itself after its own COMMIT, by the convention that file already states. Best effort: it never rejects, so an email problem can never fail or roll back a transition.
- **Admin alerts now send one email per recipient** (founder's condition 2). Previously one Resend call carried every admin in `to`, and the only thing kept from the response was its id — so a partial delivery was indistinguishable from a full one. **I could not verify, and the code does not claim, that this fixes suppression:** Resend's documentation does not state what happens to the other recipients when one address in `to` is suppressed. What it does do is stop one address sharing a request with another, and make each send's outcome visible. Logs carry the alert type and the recipient's **index**; a provider error message is run through `redactEmails()` first, because Resend's own text quotes the address it rejected.
- **Who gets the store email:** `stores.owner_email` plus active `store_users` in the three order-visible roles (`owner`, `store_manager`, `sales_staff` — the same three `storeOrderRoutes.js` gates on), de-duplicated ignoring case. **`stores.owner_email` is NULL in production for Flash Closet**, whose only active order-visible account is an owner row in `store_users`, so the `store_users` rows are the real source and `owner_email` is an extra, not a fallback. The two lookups fail independently. An empty list logs the **store id only** and returns null — never throws, never logs an address.
- **Content** (founder's condition 3): order number, item count (summed units from `order_items`), total, accept-by time in SAST, and a link to the portal Orders page. **No customer name, address or phone** — asserted in both the unit and the integration test. The link is dropped rather than sent broken if `STORE_PORTAL_URL` is blank (it has a module-level default, so in practice it is always present).
- **Portal:** every pending row shows `Accept by HH:MM · N min left`, urgent under 5 minutes, then `Overdue`, driven by one page-level 1 s tick that only runs while something is pending. Minutes round **up**, so a store is never told to give up early. The absolute time is shown next to the relative one so a wrong local clock cannot mislead on both.
- **The sound, and the constraint that shapes it:** a two-tone WebAudio beep — no audio asset, so nothing binary enters a public repo, and no new dependency. Browsers refuse to start audio without a user gesture and a reload resets that, so the sound cannot be silently automatic: **the on/off button is the unlock**, creating and resuming the `AudioContext` inside that click, with the choice kept in `localStorage`. **Off by default.** If the choice comes back from storage after a reload but no gesture has happened, the page says "Your browser is blocking the sound" rather than pretending a beep is coming. It fires only for ids in `newIds` (which already excludes everything present at first load and everything seen on focus), at most once per order and no more than once every 3 s.
- **Tests — real numbers, all run locally:**
  - New `backend/tests/unit/storeNewOrderAlert.test.js` (**25**): the recipient list (owner_email plus the three order-visible roles, active only, de-duplicated ignoring case), `owner_email` NULL, either lookup failing independently, an empty list returning null without throwing, the "no recipients" warning carrying the store id and no address, the email's order number / item count / total / SAST accept-by / portal link, `1 item` not `1 items`, no personal data, and `sendAdminAlert`'s per-recipient behaviour including a partial failure, an all-failed throw, and a provider error message that quotes an address being redacted to `[address]`.
  - `backend/tests/unit/orderStateMachine.test.js` grew by **9** (29 → 38): entering `pending_store_acceptance` emails the store exactly once with the right fields, the accept-by time is `updated_at + 15 min`, no other transition emails, an order with no `store_id` is skipped, an email failure neither fails nor rolls back the transition (COMMIT ran, ROLLBACK did not), an item-count failure still sends, the `externalClient` path does **not** fire the hook, **`updateOrderStatus` returns and commits while a deliberately held-open email send is still pending**, and a rejected notification cannot become an unhandled rejection — plus two source-level checks that `paymentController` fires it after its own COMMIT and that the overnight release now raises the admin alert.
  - New `backend/tests/integration/storeNewOrderAlert.test.js` (**9**, real local Docker Postgres): the recipient SQL against the live schema (all three order-visible roles in, the other three out, inactive excluded, `owner_email` NULL, de-duplication), and a real `paid → pending_store_acceptance` transition producing one real Resend request with the right recipients, `3 items` summed from `order_items`, `R400.00`, no customer name / email / address, and exactly one send even when the transition is attempted twice. Its rows are tagged and deleted; the test database was checked clean afterwards (`stores=0 store_users=0 orders=0 users=0`).
  - New portal `src/utils/acceptDeadline.test.js` (**8**) and `src/pages/OrdersAlert.test.jsx` (**13**): the countdown runs from `updated_at` not `created_at`, turns urgent at 5 minutes, reads `Overdue` at and past zero, rounds minutes up, shows nothing without a timestamp; the beep fires once for a genuinely unseen order and never again on later polls, never for orders already pending at first load, never at all with the sound off (no `AudioContext` is even constructed), is reported rather than faked when the browser blocks it or there is no `AudioContext`, and the switch is hidden from a role without order access.
  - Two existing files updated, not relaxed, because the admin-alert **behaviour** changed: `adminAlertEmails.test.js` and `adminAlertExtraEmails.test.js` now collect every send and assert the recipients they cover between them, with a new case pinning one address per send and the log assertions rewritten for per-recipient lines.
  - **Full backend unit suite: 113 suites / 2120 tests, all passed.**
  - **Full backend integration suite: 25 suites / 260 tests, all passed** on the final re-run. An earlier full run had 259 passed / 1 failed: `cardDeliveryCode.test.js`, on a wallet-ledger assertion whose query orders by `created_at` with no tiebreaker for two rows written in the same transaction. It passed 12/12 on an immediate re-run of that file and passed again in the full re-run, and this change touches no wallet, ledger or delivery-code path. Recorded as **FI-344**, to be fixed in its own small PR after this one merges.
  - **Full store-portal suite: 12 files / 163 tests, all passed** (was 10 / 142 before this change). `vite build` succeeds (85 modules).
- **Review round 1 (founder, 2026-12-24), two changes before merge:**
  - **The store email is now one send per recipient too.** Flash Closet's recipients are both of the founder's own addresses, and one combined email to exactly that pair is what Resend suppressed on 2026-12-23 — so the store alert had the same weakness the admin alerts had just been fixed for. The fan-out loop was extracted as `sendPerRecipient({ label, ... })`, which `sendAdminAlert` now calls with the alert type and the store email calls with `store <id>`; one implementation, and the place a second channel (WhatsApp) gets added later. Logged by store id and recipient index, never by address, and one failed recipient does not stop the others.
  - **No transition waits on the email.** `notifyStoreNewOrder` is now called **without `await`** in both `updateOrderStatus`'s post-COMMIT block and `paymentController`, each with a `.catch` as a second net, so the Paystack webhook and the customer's response never sit behind an email provider. A test holds a send open and asserts `updateOrderStatus` has already returned and committed while it is still pending, and another asserts a rejected notification cannot become an unhandled rejection. The tests that assert on the email now flush first, because the alert awaits an item-count query before it sends — which is exactly the point.
- **Risks:** an email on every new order (fine at one store, worth watching as stores grow); the hook sits in `updateOrderStatus`, the most load-bearing function in the backend, so it is after COMMIT, in the `!externalClient` branch only, and cannot reject; the per-recipient change touches the path all seven admin alerts share, so the existing admin-alert tests were updated to assert the new shape rather than relaxed.
- **Not verified from here:** that an email actually lands in a real inbox — that needs a test order against the real deployment, which is the founder's to run. I did not touch Resend.
- **Open:** FI-342 (store socket, needs an auth decision), FI-343 (the 15–30 minute window).

---

## 2026-12-22 — Customer app crash screen (`fix/user-app-crash-screen`, FI-318)
- **Founder:** approved a hand-written boundary inside `SafeAreaProvider` wrapping `FlashProvider`, with six conditions: a fully self-contained fallback; exact wording; Sentry only inside the DSN guard with no personal data; **check FlashProvider's unmount cleanup before building and report what a retry costs**; don't touch the driver app, record its crash screen as an FI; don't publish the OTA.
- **Root cause:** `App.js` rendered `SafeAreaProvider → FlashProvider → AppNavigator` with no error boundary anywhere. React's default for an uncaught render error is to unmount the whole tree, which in a published build is a blank screen or a closed app, with no red-screen overlay (that is a dev-server feature, as the existing `Sentry.init` comment already explains).
- **Does the driver app have the same gap? No.** It already exports an expo-router `ErrorBoundary` (`app/_layout.js:107`), which hides the native splash, reports under the DSN guard and offers "Tap to retry". Its screen is developer-style, though — raw message and full stack shown to the driver — so that is recorded as **FI-327** rather than changed here. The customer app cannot use the same trick: it uses classic React Navigation, which has no `ErrorBoundary` convention.
- **Cleanup audit before building (founder's condition 4) — no leak found.** Every listener and timer in the customer app has unmount cleanup:
  | Resource | Where | Cleanup |
  |---|---|---|
  | AppState (push re-sync) | `context/FlashContext.js:277` | `sub.remove()` |
  | AppState (unrated order) | `App.js:271` | `sub.remove()` |
  | AppState (carousel, payment confirm, retry-on-return) | `hooks/useAutoCarousel.js:50`, `usePaymentConfirmation.js:115`, `useRetryOnReturn.js:49` | `sub.remove()` |
  | Notification taps | `hooks/useNotificationTaps.js:46` | `sub.remove()` |
  | Reduce-motion listener | `components/Skeleton.js:26` | removed |
  | Socket (tracking, chat) | `screens/TrackingScreen.js:216`, `screens/ChatScreen.js:88` | `live.close()` + `stop_tracking`; `close()` sets `closed` so socket.io will not auto-reconnect |
  | Fallback poller + 15 s tick | `screens/TrackingScreen.js:244, 329` | `stopPolling()`, `clearInterval` |
  | `ErrorUtils` global handler | `App.js` | restores the original handler |
  | `installNotificationHandler()`, `Sentry.init()` | `App.js` module scope | run once per bundle load, not per mount, so a remount cannot duplicate them |
  - FlashProvider holds **no socket** of its own; sockets live in the two screens above, inside the boundary's subtree.
  - In-flight fetches (hydrate, products, profile) resolve into the unmounted instance and set state on a dead component: a no-op, not a leak. A remount refetches.
  - A test now pins that a mounted child's effect cleanup really runs when the boundary catches, so "retry is safe" is asserted rather than assumed.
- **What a customer loses on retry:** the navigation position (back to the first screen), any screen-local state (checkout fields, a chat draft), the in-memory products list (refetched automatically), and the splash plays again. **What survives:** the signed-in state (token in SecureStore, user in AsyncStorage) and a **signed-in** customer's cart (`FLASH_CART_<userId>`). **What does not survive, pre-existing:** a signed-out customer's cart — written to `FLASH_CART_ANON` but never read back, because hydration only reads a cart inside `if (storedUser)`. Recorded as **FI-328**; not caused by this change and not fixed here.
- **Fix:** new `components/ErrorBoundary.js` (class, `getDerivedStateFromError` + `componentDidCatch`), wrapped around `FlashProvider` inside `SafeAreaProvider`. Hand-written, not `Sentry.ErrorBoundary`, so the screen works with no DSN (FI-263). Reporting sits in `componentDidCatch` inside the `EXPO_PUBLIC_SENTRY_DSN` guard and a try/catch, sending the error and component stack only; nothing in the app calls `Sentry.setUser`, and `sendDefaultPii` is false. The fallback uses only `View`, `Text`, `Pressable` and `StyleSheet` — no safe-area import, no context, no navigation, no images, no custom fonts, no API call.
- **Tests:** new `__tests__/ErrorBoundary.test.js` (13): wording, nothing technical shown, button role and a 48 pt tap target, retry recovers, retry re-shows the screen if it crashes again, effect cleanup runs, renders with no DSN, reports exactly once with only the component stack, survives a Sentry failure, and two source-level checks on where `App.js` puts the boundary. Customer app suite: **45 suites / 409 tests, all passed** (was 44 / 396).
- **Not caught, by React's design:** event-handler errors, async errors (rejected promises, timers), errors thrown by the boundary itself, native crashes. Those still reach `global.ErrorUtils`.
- **Open:** FI-327 (driver crash screen, founder's decision), FI-328 (guest cart), FI-263 (without a DSN the customer sees the screen but no report reaches Sentry). **No OTA published — the founder publishes it after merging.**

## 2026-12-22 — Customer and driver app tests now run in CI (`ci/app-tests`, FI-319)
- **Founder:** approved the simple version (not a matrix), with four conditions: install → tests → audit per app with the audit steps untouched; no secrets and no `EXPO_PUBLIC_*` in CI; no `--forceExit`, `--passWithNoTests`, retries or skips; report the first GitHub run's real numbers.
- **Why:** the `mobile-check` job only ran `npm ci --ignore-scripts` and `npm audit`. Both apps' jest suites — including every Feed test — ran only when someone ran them by hand, so a backend response change that broke a screen passed CI untouched (audit S-08).
- **Checked before changing anything:**
  - Both suites already pass locally: customer app **44 suites / 396 tests**, driver app **16 suites / 144 tests**. Nothing had to be fixed, skipped or weakened.
  - **No new dependencies needed:** both apps already have `"test": "jest"`, the `jest-expo` preset, `@testing-library/react-native` and `react-test-renderer`.
  - **`--ignore-scripts` is enough for jest:** the only packages with install scripts are `@sentry/cli` (release uploads), `fsevents` (macOS only) and, in the driver app, `unrs-resolver` (used by `expo lint`).
  - **No env vars are needed, and adding one would be wrong:** `__tests__/ApiAddress.test.js` in both apps sets and deletes `EXPO_PUBLIC_API_BASE_URL` itself and asserts the error when it is unset. My own shell had no Expo variables set, so the local run did not depend on one either.
  - `main` has no branch protection, so renaming the job breaks no required check.
- **Change (`.github/workflows/ci.yml` only):**
  - Job renamed "Mobile — Tests & Dependency Check", with `timeout-minutes: 20` so a hung render test fails fast instead of sitting for GitHub's 6-hour default.
  - `npm test -- --ci` for each app, placed between that app's existing install and audit steps. The audit steps are unchanged, `continue-on-error: true` included.
  - Blocking by design: no `continue-on-error` on the test steps. `--ci` only makes snapshot handling strict (neither app has snapshots).
- **Tests:** see the PR body for the first GitHub run's real counts and duration.
- **Open:** none. If a test ever proves flaky on the runner, it gets fixed or reported — never skipped.

## 2026-12-22 — One app rating per user per 60 seconds (`fix/app-rating-duplicate-window`, FI-311)
- **Founder on the audit (#151) and this fix:** FI-311 approved as planned, with four conditions: both statements on the transaction's own client; backdate rather than sleep in tests, and race on separate connections with `Promise.all`; no personal data logged on a skip; no index and no schema change, with a note on the index to add later.
- **Root cause (confirmed before changing anything):**
  - `POST /api/users/app-rating` → `UserController.rateApp` validated 1–5, then `User.rateApp` ran a bare `INSERT INTO app_ratings`. No duplicate check anywhere, and the table has no unique constraint (deliberately — the migration comment says the client prompts once per device).
  - #149 fixed the client side of FI-310, but a retry, an older build or a script could still post repeatedly. Two real rows 0.68 s apart.
- **Fix (backend only; no migration, no new dependency, no app change):**
  - `src/models/User.js` `rateApp`: one `BaseModel.transaction`; on the transaction's own client, `SELECT pg_advisory_xact_lock(hashtext($1::text))` then `INSERT ... SELECT ... WHERE NOT EXISTS (a rating for this user in the last 60 seconds)`. Returns true if a row was written, false if skipped.
  - An advisory lock, not a row lock: there is no row yet to lock, and under READ COMMITTED both concurrent `WHERE NOT EXISTS` checks see nothing. Same primitive and keying as `assignDriver` in `orderStateMachineService`, which is already live.
  - `src/controllers/userController.js`: comment only. The response stays `201 {success:true}` either way, and nothing is logged on a skip.
- **Tests (real numbers):**
  - New `tests/unit/appRatingDuplicate.test.js` (8): asserts the statement order, that the lock is keyed on the user id, that the window is inside the INSERT, that the pool is never used directly, and that a skip logs nothing. **5 of the 8 fail on the pre-fix code** (the 3 that pass are the response-shape ones, which should).
  - New `tests/integration/appRatingWindow.test.js` (7) against the local Docker Postgres: all 7 pass; **all 7 fail on the pre-fix code**.
  - **The lock was proved load-bearing:** with it removed but the window check kept, the two race tests fail (both calls insert) and the other five pass. Restored immediately afterwards.
  - Backend unit: **112 suites, 2,077 tests passed** (was 111/2,069).
  - Integration on the local Docker DB: see the PR body for the run's real numbers.
- **Open:** none for FI-311. No index was added, per the founder; `(user_id, created_at)` is the index to add if `app_ratings` ever grows.

## 2026-12-22 — Admin panel: a chat report can be resolved again (`fix/chat-report-resolve`, FI-307)
- **Founder on #149 (merged 2026-12-22):** approved. The founder merged it and is publishing the customer OTA. FI-311 approved as planned (60-second window, race-safe, same success response, no new row, no DB change), as its own PR after FI-307. Next: FI-307, then stop for review.
- **Root cause (confirmed before changing anything):**
  - The `chat_reports` "Resolve" action had `component: false` and only a confirm. For such a record action, AdminJS's front end sends a **GET with no body** (`callActionApi`: only `delete` posts).
  - So no outcome ever arrived, the handler answered "Choose reviewed, actioned, or dismissed.", and nothing was saved.
  - Reproduced through the real panel on the local DB (a scratchpad smoke script). The Chrome extension wasn't connected, so this was checked through the panel's API, not by clicking.
  - The saving logic itself worked once an outcome was posted, so the missing form was the whole bug.
- **Fix (backend admin panel only; no migration, no new dependency):**
  - `adminPanel.js`: chat_reports Resolve uses the existing `FeedModeration.jsx` form (one button per outcome, optional notes), with no confirm in front. Opening it (GET) changes nothing. Notes are trimmed, and empty notes are saved as none.
  - `adminComponents/FeedModeration.jsx`: text is looked up as `<resource>.<action>` first, so chat reports get their own wording.
  - `config/adminCoverage.js`: the chat_reports text.
- **Tests:**
  - Backend unit **111 suites, 2,069 tests** passed (with coverage); new `tests/unit/adminChatReportResolve.test.js` (11).
  - Integration on the local Docker DB: 21 of 23 suites passed (240 of 244 tests). The 2 failures (`unpaidStockHold`, `cardDeliveryCode`) were 30-second test timeouts while the laptop was at 100% CPU during the founder's OTA publish, with database connection timeouts in the log. That code isn't touched here. CI ran the full suite on a clean runner (see the PR).
  - The real panel, before and after: before, the GET gave the error and the report stayed pending. After, the form is served, opening it shows no error, an outcome resolves it (one audit row), and a second attempt is refused. The rebuilt component bundle contains the chat-report text.
- **Next:** founder review. Then FI-311.

## 2026-12-22 — Customer app: the report sheet's Done button and the rating pop-up (`fix/report-done-rating-gate`, FI-309, FI-310)
- **Founder:** two bugs found on real iPhones. Confirm each root cause, fix with the smallest change, then a customer OTA. Plan only for a backend guard on repeat app ratings. The Feed switch stays off in production.
- **FI-309, the report sheet's Done button (confirmed):**
  - The Done button used `styles.send` (`flex: 2`). In React Native's Yoga, a positive `flex` sets a zero flex basis (`Node::processFlexBasis`). The sheet doesn't grow, so there's no free space (`CalculateLayout.cpp`, step 5). The button stays at its padding, and the "Done" text gets 0 height: the black bar with no text.
  - **Fix:** Done has its own style without flex. A tap on the dark backdrop closes the sheet, like Cancel.
- **FI-310, the rating pop-up (both readings confirmed by tests on the old code):**
  - (b) After the driver rating, `onRated` cleared App.js's order before `setStep('app')`, so the pop-up closed at once. The next pop-up then opened on the stale "rate Flash" step.
  - (a) Two quick taps on that Submit posted twice.
  - **Fix:** the pop-up stays open through the "rate Flash" step, and `onRated` is called once the flow is done. A ref blocks a second tap on both Submits. The steps reset when the pop-up is hidden. Stars got test ids. When the pop-up appears is unchanged (App.js untouched).
- **FI-311 (Low, open):** the backend accepts any number of app ratings. Plan only, in the PR.
- **Tests (jest, local; CI doesn't run the app's tests):** customer app **44 suites, 396 tests** passed.
  - New `__tests__/RatingGateModal.test.js` (10): 7 failed on the old code, all pass now.
  - New `__tests__/FeedReportSheet.test.js` (5): 3 failed on the old code (the Done style had `flex: 2`; no backdrop), all pass now.
  - `expo export` (iOS) bundled the app.
- **Not checked:** on a phone. That needs the OTA.
- **Next:** founder review, then the customer OTA after merge. Then FI-307.

## 2026-12-22 — Feed phase 1: Restore post and Restore comment in the admin panel (`feat/feed-restore`)
- **Founder on PR 5 (#147, merged 2026-12-22):** keep support@flashdelivery.co.za as the contact in the Feed rules (the founder's decision). The website Terms now have the Feed rules as **A18** (flash-website-rebuild PR #6, merged 2026-12-21 22:54 UTC, merge commit `7ebb894`; A18 effective 22 December 2026). Next: this PR, then FI-307. Stop for review each time.
- **Why:** the founder's decision on PR 3 (#145): Restore post and Restore comment as their own small PR, with a required reason and an audit row in the same transaction, only offered on removed items, and before the Feed switch is ever turned on. **The `feed` switch stays off.**
- **Changed (backend admin panel and docs; no migration, no new dependency, no app change):**
  - `services/feedModeration.js`: `restorePost` and `restoreComment`, each in one transaction with its `admin_actions` row (`feed_post_restore`, `feed_comment_restore`, with the reason).
    - A post: only one Flash removed (`not_removed` otherwise). If the store has deleted it meanwhile, it is restored but stays deleted, and the notice says customers still don't see it.
    - A comment: only one Flash removed (`deleted_by = 'admin'`). **A comment its author deleted is never brought back.** The post row is locked first (the same order as removing), and the comment count is recounted.
    - Reports stay as they were resolved; restoring changes no report.
  - `adminFeedModeration.js`: "Restore post" (only on a post with `removed_by_admin`) and "Restore comment" (only on a comment with `deleted_by = 'admin'`).
  - `adminComponents/FeedModeration.jsx`: their form text, with a normal (not red) button.
  - `config/adminCoverage.js`: the feed_posts and feed_comments texts.
  - `docs/FEED_TERMS_DRAFT.md`: now records that the section is **published as A18**, with the published wording, the contact, and the Privacy Policy's new section 3 line. The filename is kept. The website is the source of truth. I checked the merged source of PR #6, not the live page.
- **Tests:**
  - Backend unit **110 suites, 2,058 tests** passed (with coverage); `adminFeedModeration.test.js` gains 9 restore tests.
  - Integration on the local Docker DB **23 suites, 244 tests** passed, no rows left behind. `feedModeration.test.js` gains 4 tests: restore post (visible to customers again, audited, only once), a post the store deleted, restore comment (recount, audited, the report stays actioned), and an author-deleted comment is refused with nothing written.
  - The real AdminJS panel on the local DB (scratchpad smoke script, not committed): the restore actions are offered only on removed items (not on an author-deleted comment, and refused even when posted directly); restore without a reason is refused; both restores work through the panel API; the rebuilt component bundle contains the new form text.
- **Still open from the Terms:** the 24-hour review promise, the retention period, and re-acceptance (G3). All are listed in `docs/FEED_TERMS_DRAFT.md`.
- **Next:** founder review. Then FI-307.

## 2026-12-22 — Feed phase 1, PR 5: the customer app's Feed (`feat/feed-app`, FI-227)
- **Founder on PR 4 (#146, merged 2026-12-21):** the portal auto-deploys on commit. The founder will click through the live Feed page and make one real test post as Flash Closet, which also tests the Cloudinary upload. Order from here: PR 5, then the Restore PR (before the switch is ever turned on), then FI-307. Stop for review each time.
- **Why:** step 5 of the approved Feed phase 1 plan. **The `feed` switch stays off.**
- **Changed (customer app only; no backend change, no migration, no new dependency):**
  - **`screens/FeedScreen.js` rewritten:**
    - Gone: the "Share your Flash fit…" composer and its developer alert, the tap-dots, and the delete-post menu (customers can't post).
    - Posts: store name and logo, swipeable photos (`ProductGallery`, square, page dots), caption, product chips (photo, name, price or "Coming soon") that open the real Product page in the Shop tab (`navigate('Shop', { screen: 'Product', initial: false })`, `normaliseProduct`; coming soon can't be bought there).
    - Likes take the server's count; a second tap while one is on its way is ignored.
    - Comments: "First L." names, "You" on your own. A "…" menu offers Delete on your own, and Report or Block on anyone else's (three buttons, the Android limit). A comment list that fails to load offers "Tap to try again".
    - Posts: a "…" menu with Report.
    - Switched off: "The Flash Feed is coming soon" (no posts, no next page). Switched off while open (503 `FEATURE_OFF`): the screen reloads into that state, with no alert. On with no posts: its own empty state.
    - **FI-227 fixed** (request generation, no next page during a refresh, de-duplicated pages).
  - **`components/FeedReportSheet.js` (new):** the five approved reasons (spam, offensive, harassment, scam, other) and optional details (1,000 characters). The thanks (or "Already reported") shows inside the sheet, and the sheet opens after the menu alert has closed: on iOS a modal or alert raised while the other is closing can be lost. A failed send keeps the sheet open.
  - **`screens/BlockedAccountsScreen.js` (new), Profile > Blocked accounts (decision 7):** the list, Unblock with a confirm, empty and offline states. It works with the switch off.
  - `components/ProductGallery.js`: optional width, height, fit and test-id prefix; the defaults keep the product page unchanged.
  - `services/api.js`: report, block, delete-comment and blocks wrappers. `services/feed.js` (new): the reasons and small helpers.
  - **Terms (decision 11):**
    - `docs/FEED_TERMS_DRAFT.md`: a draft Feed section for the website Terms, for the founder to approve and publish.
    - The app's Terms acceptance screen now mentions "the Flash Feed’s community rules".
- **Tests (jest, local; CI doesn't run the app's tests):** the whole customer app suite **42 suites, 381 tests** passed.
  - New `__tests__/FeedScreen.test.js` (22): off, empty, the post, product navigation, likes, comments, report, block, `FEATURE_OFF`, FI-227.
  - New `__tests__/BlockedAccounts.test.js` (9).
  - The existing Feed and gallery tests are unchanged and pass.
  - `expo export` (iOS) bundled the app.
- **Not checked:** the screen on a phone. It needs an OTA or a dev build, and the Feed is off. The founder's preview test (`FEED_PREVIEW_USER_IDS`) is the real check.
- **Context, not changed:** a product from a partner store opened from the Feed can already be bought from Home today. Its pickup point is still Flash Closet's (**FI-094**, Critical for partner stores).
- **Founder to-dos after merge:**
  1. Approve and publish the Terms section, before the OTA.
  2. Publish the customer OTA 1.1.0.
  3. Test with preview accounts.
- **Next:** founder review. Then the Restore PR, then FI-307.

## 2026-12-21 — Feed phase 1, PR 4: the store portal's Feed page (`feat/feed-portal`)
- **Founder answers on PR 3 (#145, merged 2026-12-21):**
  - "Remove and resolve" also removing posts: keep it;
  - **Restore:** "Restore post" and "Restore comment" (reason required, audit-log row in the same transaction, only offered on removed items) as their own small PR, **after PR 4 and before the Feed switch is ever turned on**;
  - FI-307 stays Medium, fixed as its own small PR right after the Feed work;
  - FI-308 fine as recorded.
- **Why:** step 4 of the approved Feed phase 1 plan. **The `feed` switch stays off.**
- **Changed (store portal only; no backend change, no migration, no Render setting):**
  - **New `pages/FeedPage.jsx` at `/feed`**, linked for owner and store_manager only (`utils/roleNav.js`, decision 1; the backend already refuses other roles).
  - **Banner:** "The Feed isn't live yet…" while the switch is off, "The Feed is live…" once it is on (`feed_live` from the list).
  - **List:** newest first, "Load more"; each post shows its cover, caption, date, photo/like/comment counts and tagged products (coming soon labelled; a product deactivated since tagging is marked "customers don't see it").
  - **A post Flash removed** says "Removed by Flash" and offers only Delete.
  - **New post:** 1 to 5 photos (the first is sent with the post, the rest added after; a failed extra photo keeps the post and says so), caption (500 characters, counter), up to 6 of the store's active products. Photos, size, type and the product limit are checked before anything is uploaded.
  - **Edit:** caption and products; only what changed is sent. A tagged product that was deactivated is listed so it can be unticked.
  - **Photos:** add, reorder, remove (not the last one); every change sends the whole new order plus the order the page loaded, so a change from another tab is refused (409) and the page reloads.
  - **Delete:** asks first.
  - `services/api.js` gains the six `/api/store-feed` wrappers; `index.css` gains the Feed styles.
- **Tests (vitest):** new `pages/FeedPage.test.jsx` (35: banner both ways, list, removed post, empty and no-access states, Load more, new post and its photo/product limits, refused caption, partial photo failure, edit sends only changes, deactivated product, 409s, photos, delete, nav by role); `services/api.test.js` +3 (paths, methods, multipart without a manual Content-Type).
- **Verified locally:** the whole portal suite **10 files, 142 tests** passed; `vite build` passed. **Against the real backend** (local Docker DB, a throwaway store, no storage, payment or email keys): owner login and CORS for the portal origin; the list shape the page reads (`posts`, `hasMore`, `feed_live`, photos, products with `is_active` / `coming_soon`); edit; the approved "links" wording; photo reorder; 409 for a stale photo order and for a removed post; a removed post deleted; a create failing cleanly when storage isn't configured (nothing written). 18/18 checks passed; the seeded rows were deleted afterwards.
  - **Not checked:** how the page looks in a browser (the Chrome extension wasn't connected), and a real photo upload (needs Cloudinary, which I don't call locally).
- **Founder to-do after merge:** deploy the portal. Stores can then prepare posts; customers still see nothing until the switch is on.
- **Next:** founder review. Then PR 5 (customer app), the Restore PR, then FI-307.

## 2026-12-21 — Feed phase 1, PR 3: admin moderation for the Feed (`feat/feed-admin`)
- **Founder answers on PR 2 (#144, merged 2026-12-21):**
  - the v50 ledger sha is `73a3d32b912089dda4d225600cc54d392a99d907b7a31c6eaa11a5cb70707e43` (the shortened form given earlier was a typo); it is now written in full here and in `PROD_MIGRATIONS.md`;
  - the Feed wording and the report reasons (spam, offensive, harassment, scam, other) are approved;
  - no per-store post cap for now (FI-305 stays recorded);
  - the founder extends `feedBlockedWords.js` later, and the draft stays;
  - preview testers wait until the app and portal screens exist.
- **Why:** step 3 of the approved Feed phase 1 plan. **The `feed` switch stays off.**
- **Changed (backend and admin panel only; no migration, no Render setting):**
  - **New menu group "Feed moderation"** (`src/adminFeedModeration.js`), with three read-only screens, newest first:
    - **Feed reports:** what was reported and its text, whether it is still visible, the reason, the status, the reporter's name. Actions: **Resolve** (reviewed / actioned / dismissed, notes optional) and **Remove and resolve** (reason required).
    - **Feed posts:** author, caption, status, counts, photo links. Action: **Remove post** (reason required).
    - **Feed comments:** author, text, status. Action: **Remove comment** (reason required).
  - **`services/feedModeration.js`:** each action and its `admin_actions` row commit in one transaction, with the post or report row locked. A removed post gets `removed_by_admin`, and a removed comment is soft-deleted (`deleted_by = 'admin'`, comment count recounted). Nothing is deleted. Only one admin can resolve a report.
  - **"Remove and resolve"** also handles post reports by removing the post (the plan said "Remove comment and resolve"); this is flagged in the PR for the founder.
  - **One form component** (`adminComponents/FeedModeration.jsx`) for the four actions.
  - Pages show names only, never phone numbers or emails.
  - `adminResourceDefaults.js` (sort by `created_at`), `adminCoverage.js` (the three tables are now real resources).
- **Tests:**
  - New `tests/unit/adminFeedModeration.test.js`: registered, sorted and read-only; who sees which action; a missing or too-long reason writes nothing; outcome messages.
  - New `tests/integration/feedModeration.test.js` (7): remove post (hidden from the Feed, audited, repeat and missing handled); remove comment (recount, audit); two admins resolving at once (exactly one wins); remove and resolve for comment and post reports; names only on the pages.
- **Verified locally (Docker test DB only, nothing against production):** unit **110 suites, 2,049 tests** passed, with coverage (gate passed); integration **23 suites, 240 tests** passed; no test rows left behind.
  - **Real admin panel (AdminJS) smoke run** on the local DB: admin login, all three lists, the right actions offered (no edit or delete), photos shown on a post page, a missing reason refused, every action succeeded, the database and 5 audit rows correct. **Not checked:** how the form looks in a browser.
- **Recorded:** FI-307 (Medium, chat reports probably can't be resolved from the panel; found by reading the code), FI-308 (Low, a rare deadlock between a customer deleting their comment and an admin removing it). FI-305 updated with the founder's decision.
- **Not built (not in the plan):** a Restore action, and telling the store or customer about a removal.
- **Next:** founder review. Then PR 4 (store portal "Feed" page).

## 2026-12-21 — Feed phase 1, PR 2: the Feed backend, customer and store (`feat/feed-backend`, FI-298, FI-299, FI-300); v50 applied in production
- **v50 applied (founder, 2026-12-21 21:34 SAST, outside the awake window).** Step D `APPLY COMMITTED`; step E PASSED (production == AFTER `a34e3f32…2d4224e0`, 84,473 bytes, 71 tables; one v50 ledger row). Security advisor 0 ERROR / 0 WARN, INFO `rls_enabled_no_policy` ×71 (+`feed_reports`, expected). Backup `flash_public_20261221_210756_pre-v50.dump`, sha256 `b9dada9e…fd96c1`. [Second review](https://github.com/VuyoMakasana/Flash-App/pull/143#issuecomment-7923511376). Recorded in `PROD_MIGRATIONS.md` (row + v50 details). Ledger sha `73a3d32b912089dda4d225600cc54d392a99d907b7a31c6eaa11a5cb70707e43` = the file sha (founder confirmed 2026-12-21; the shortened form first reported was a typo; corrected in PR 3). FI-269 is fixed (the `driver_free_month` row exists).
- **Why:** step 2 of the approved Feed phase 1 plan (decisions 1–11, 2026-12-20). **The `feed` switch stays off**; nothing changes for customers until the founder switches it on, apart from the preview list.
- **Changed (backend only; no migration, no Render setting):**
  - **Customer `/api/feed`.** GET answers an empty page with `feed_enabled: false` while the Feed is off for the customer. Like, comments, reports and block-author need the Feed on (`requireFeedAccess`: the switch, or `FEED_PREVIEW_USER_IDS` while it's off; `FEATURE_FEED=off` shuts out everyone). Blocked accounts (list, unblock) and deleting your own comment always work.
  - **What is visible:** store posts only (not deleted, not removed by Flash, store active and approved). Old-app fields keep their meaning; `tagged_products` lists buyable products only; new `photos`, `store`, `products`.
  - **FI-298:** a like runs in one transaction with the post row locked, and the count is recounted.
  - **FI-299:** comments only go on visible posts.
  - **FI-300:** commenters are shown as "First L.", with no user ids.
  - **Text rules** (`utils/feedText.js`, draft word list `config/feedBlockedWords.js`): 500 characters, no links, blocked words after look-alike swaps.
  - **Reports:** five reasons, one per person (409), both admins emailed without reporter details. **Blocks:** `user_blocks`, user → user; the author comes from the comment.
  - **Limiters:** per customer: comments 10/min, likes 60/min, reports + blocks 10/hour.
  - **Store `/api/store-feed` (new):** owner and store_manager only; writes behind `store_portal_writes` + `storeWriteLimiter`; every query scoped to the token's store (another store's post is a 404). Products: the store's own active products (coming soon allowed), at most 6, each once, checked before uploading. `feed_post_products.store_id` is never trusted as a link (founder's v50 review note). Photos: 1–5, stale reorder 409, upload deleted on a definite refusal. A post Flash removed can only be deleted. Every write goes to `store_actions`. The list says `feed_live`.
  - **Upload helper:** `middleware/upload.js` `withOneImage` was moved unchanged from `storeInventoryRoutes.js` (shared by inventory and the store Feed).
  - **Switches:** `featureSwitches` gains `feed`, which fails closed.
- **Tests:**
  - **New:** `tests/unit/feedText.test.js`, `tests/unit/feedAccess.test.js`, and `tests/integration/feedPhase1.test.js` (31: switch and preview, roles, scope, product and photo rules, old-app fields, concurrent likes, comment rules and limit, reports and emails, blocks both ways, removed posts, store not live).
  - **Updated:** `featureSwitches.test.js`, `featureSwitchGuards.test.js` (11 guarded and 5 never-blocked Feed routes), `feedController.test.js`, and `feedStorePostsMigration.test.js` (comments on old customer posts inserted directly; the code now reads the `feed` row).
- **Verified locally (Docker test DB only, nothing against production):** unit **109 suites, 2,030 tests** passed, with coverage (gate passed); integration **22 suites, 233 tests** passed.
  - **A real local failure on the way:** the first run of the new integration file timed out in `beforeAll` (a slow cold start, see FI-302). Its rows were left behind and broke the v49/v46 rollback tests in the next full run. I deleted the tagged rows, gave that `beforeAll` 120 s, and the full run then passed and left no rows.
- **Recorded:** FI-298, FI-299, FI-300 fixed here. FI-269 fixed by v50. New, all Low: FI-304 (comments stop at 100), FI-305 (no per-store post cap), FI-306 (the one-photo upload has no text-field limits).
- **Founder to-dos:**
  - confirm the v50 ledger sha;
  - approve the Feed wording, the draft word list and the report reasons;
  - `FEED_PREVIEW_USER_IDS` in Render when testing.
- **Next:** founder review. PR 3 (admin panel: reports, remove/restore) after this merges.

## 2026-12-21 — v50 Feed schema (Feed phase 1, PR 1), migration only, and the `migrate.js` skip rule (`feat/v50-feed-schema`, FI-269, FI-301)
- **Why:** step 1 of the approved Feed phase 1 plan (founder decisions 1–11, 2026-12-20): the tables and columns the Feed PRs 2–5 need, in its own PR so the founder can run steps A–E before any code uses them.
- **Changed (schema, applied in production only by the founder through steps A–E after merge):**
  - `feature_switches`: the key CHECK also allows `feed` and `driver_free_month`; seeds `feed = false` and `driver_free_month = true` (decision 4; closes FI-269 once applied). `ON CONFLICT DO NOTHING`, so an existing value is never overwritten.
  - `feed_posts`: `store_id` (FK to `stores`), `image_urls` (jsonb array, at most 5), `removed_by_admin`; `user_id` becomes nullable with a one-author CHECK; `idx_feed_posts_store`.
  - `feed_comments`: `deleted_at` / `deleted_by` (soft delete, `author` or `admin`).
  - `feed_post_products`: `idx_feed_post_products_post`.
  - New `feed_reports` (one report per reporter per post or comment, status pending / reviewed / actioned / dismissed), RLS on, no policies, nothing for `anon` / `authenticated` (rule 9).
- **Changed (code):** `migrationFile.applyMigrationFile` skips a file the ledger already records with the same sha256 and refuses a different one before running it (FI-301, decision 9: before this, the next `migrate.js` run after v50 would fail inside v44, which demands exactly 8 switch rows). `migrate.js` gets `migrateV50` (which now owns `pool.end()`). `adminCoverage.js` lists `feed_reports`. No route, controller or app change.
- **Bug found by the schema check, fixed before commit:** the first version of the ledger lookup wrapped the ledger SELECT in a `CASE WHEN to_regclass(...)`, which still fails on a fresh database (Postgres resolves the table before running the query). Local tests had missed it because the test DB already had the ledger. Now two queries; new unit test for the fresh case.
- **Verified locally (nothing against production):**
  - Step D's rehearsal by hand (throwaway `postgres:17`, `--network none`, baseline restored): apply, re-apply no-op, wrong sha refused, rollback back to the start; the change applied to the old baseline gives AFTER `a34e3f32…2d4224e0` (84,473 bytes, 71 tables). Run again with the final file sha `73a3d32b…`.
  - `schema_check.sh`: PASS, 0 unaccepted differences.
  - Fresh local test DB: `migrate.js` twice (second run skips all 9 ledger files, v42–v50); then unit **107 suites, 1,956 tests** and integration **21 suites, 202 tests**, all passed. New `feedStorePostsMigration.test.js` (13 tests), skip-rule unit tests (5).
- **Recorded:** FI-298–FI-300 (Feed, for PR 2), FI-301 (fixed here), FI-302 (slow local start, not the #142 deploy failure, founder 2026-12-21), FI-303 (a skipped file still logs "completed", Low), FI-073 updated (the DB-verify log line appears on healthy Render starts too).
- **Next:** founder second review, then steps A–E; PR 2 (Feed backend) only after step E passes.

## 2026-12-20 — Delivery code: wrong codes are counted, the order is checked first, and completion is one transaction (`fix/delivery-code-attempts`, FI-292, FI-294, FI-295)
- **Why (FI-292, High, money gate):** the delivery code is the only way a driver completes an order (cash and card) and releases the payout. Wrong codes were never counted (`verifyOtp` added 1, then threw, and the rollback erased it), so the only brake on guessing was 3 per minute per IP. The code was checked before the order, so another driver could use up someone else's code (and, once counted, lock it). Founder question 1: the right code and the cash steps (paid + commission) committed first and the completion ran after; if it failed, a cash order was left paid and never completed, and the driver couldn't retry (send-code refuses a paid cash order; the code was gone). A card order needed the customer to read a new code.
- **Changed (backend only; founder decisions A–D, 2026-12-20):**
  - `paymentController.confirmCashReceived`: one transaction. It locks the order, then checks it is this driver's (403), its payment state (409) and that it is delivered (409, FI-294). Only then does it check the code.
  - **Wrong code:** committed as a try ("That code is wrong. N tries left."). The 5th cancels the code ("Too many wrong codes. Send the customer a new code.") and emails both admin addresses (order number, order ID, driver ID, payment method; never the code or the customer).
  - **Right code:** the cash steps and `updateOrderStatus(..., { externalClient })` commit together, so if any part fails nothing is committed and the same code works again. Socket and push go after COMMIT, as `updateOrderStatus` does itself.
  - **Other answers:** a repeat confirm by the same driver on a completed order answers success (`already_completed`) and moves nothing. A code that isn't 6 digits, or an orderId that isn't a UUID, is a 400 without counting. Unexpected errors are a 500 with a calm message (the raw error text used to be returned as a 400).
  - `cashOtpService`: `verifyOtp` → `checkOtpInTransaction(client, orderId, otp)`. It runs in the caller's transaction and returns `valid | wrong | missing | expired`; it never throws for a code problem. Renamed because the contract changed completely; it has one caller.
  - `rateLimiter` / `paymentRoutes` (FI-295): the shared per-IP `otpLimiter` is replaced by per-route counters after `authenticate`, keyed by the driver's user id: new codes 3 per order per 10 minutes, confirm 10 per minute, cash-fail 5 per minute. They live in memory on the single Render instance (no Redis; founder checked); the wrong-try count is in the database.
  - `orderStateMachineService` exports `notifyReturnAwaitingReview` (for the after-COMMIT side effects). `validation.js` exports `UUID_RE`.
- **Not changed:** amounts, payouts, commission rules, Paystack, the database schema, the customer and driver apps (the driver app shows the server's message as is). FI-293 ("Cash collected" wording on card orders) stays a later driver OTA.
- **Tests:** New `tests/unit/cashOtpCheck.test.js` (7) and `tests/unit/deliveryCodeLimiters.test.js` (9: two drivers on one IP don't share a counter, the IP fallback, 3 codes per order, refused sends don't count, each limiter after `authenticate`). `tests/integration/cardDeliveryCode.test.js`: 4 → 12 tests on the real local DB (FIVE, FIVE at once, STRANGER, EARLY, FORMAT, ROLLBACK card, ROLLBACK cash + LOST, FIVE cash; the four #140 tests updated to the new answers). `payments.test.js` and `productionStateMachine.test.js` updated to the new contract. Against main's code (all limiters bypassed) the 12 integration tests fail, for the real reasons (STRANGER 400 not 403, EARLY 400 not 409, ROLLBACK cash 400 after a partial commit). Full local run: unit 107/107 suites, 1,947/1,947 tests; integration (local Docker DB) 20/20 suites, 189/189 tests.
- **CI fix (second commit):** the first CI run failed 1 of 189 integration tests: the #140 PATH test checked that the push had no 6 digits in a row, and that run's random order UUID (`fe903678-...`) contained 6 digits in a row. That check was flaky from the start (#140), not caused by this change. It now checks that the push doesn't contain the actual code. `cardDeliveryCode.test.js` re-run on the local DB: 12/12.
- **Ship:** backend deploy on merge. No migration, no OTA, no Render setting changed.

## 2026-12-20 — Feed hotfix (0): customers can't post; at most 20 posts per page (`fix/feed-posting-off`, FI-296, FI-297)
- **Why:** step 0 of the approved Feed phase 1 plan (founder, 2026-12-20). `POST /api/feed` let any signed-in customer create a post with any image link, shown to every customer, with no moderation (FI-296, High). `GET /api/feed` put `?limit=` straight into the SQL (FI-297).
- **Changed (backend only, `feedController.js`):** `createPost` always answers 403 `FEED_POSTING_OFF` ("Posting to the Feed isn't available yet.") and writes nothing. `getFeed` returns at most 20 per page; a bad `limit` / `page` falls back to 20 / 1 (no new 400s, since the apps only send `?page=N`). Routes, model, likes, comments, delete, DB and apps unchanged. Production had 0 feed posts, comments and likes (founder's read-only check).
- **Tests:** new `tests/unit/feedController.test.js`, 20 tests; 17 of them fail against the old controller. Full backend unit suite locally: 104 of 105 suites, 1,925 of 1,927 tests passed; the 2 failures were in `generalLimiter.test.js` (335 s in the full run; it has nothing to do with the Feed), which then passed 16/16 on its own. The failure text was not captured, so the cause is not confirmed (likely its 240 s timeouts on hundreds of requests under load). CI result in the PR.
- **Ship:** backend deploy on merge. No migration, no OTA.
- **Next:** PR 1 (v50 migration), which stops for the second review and A–E.

## 2026-12-18 — Checkout: the customer confirms the drop-off point; only the server's fee is shown (`launch/checkout-dropoff-confirm`, FI-278, founder decisions D–G)
- **Why (FI-278):** when no saved address with coordinates was selected, checkout silently sent the phone's GPS position as the drop-off point. The server checks the service area, prices the delivery (R90 within 5 km of the store, R180 beyond) and routes the driver from that point, so a customer at work ordering to home was priced, checked and routed from work. Checkout also showed an estimated fee (R90 default, or a pick-a-driver "quote" the server never charged, FI-284).
- **Changed (customer app only, no backend, pricing or payment change):**
  - New `services/dropoffPoint.js` (pure rules) and `components/DropoffPinModal.js` (map with a fixed centre pin, "Deliver here" / "Cancel"; Apple Maps on iPhone, as TrackingScreen).
  - `CheckoutScreen.js`:
    - A selected saved address with lat/lng is used as is (no lookup, no GPS, no location permission needed), but only while the address field still shows its text. Otherwise the shown text is looked up, so the point always belongs to the address the customer sees (this also closes an older race where a restored draft landed after the default address was selected and was sent with the default's coordinates).
    - Anything else is geocoded with ", Gqeberha, South Africa" added when no metro city was typed (G), then confirmed on the pin for every typed address (E).
    - Not found (or geocoder error): an alert offers "Edit address" (no order) or "Use my current location". Permission is asked only then, and that point is also confirmed on the pin. GPS is never read silently.
    - A restored draft whose text is exactly one saved address is re-linked to it.
    - The old up-front location-permission block is gone.
    - No estimated fee or total: Delivery reads "Worked out from your confirmed address", Total "Shown before you pay". The driver-card fee is removed (FI-284). No total is passed to Payment.
  - `PaymentScreen.js`: shows only the server's order figures (subtotal, delivery fee, Premium discount when there is one, total). "Getting your total…" while loading; on failure, a message and "Try again". Pay (and cash Confirm) stays disabled until the order has loaded. Any `total` in the route params is ignored.
  - `FlashContext.js`: `placeOrder` no longer sends `delivery_fee` / `total` (the server never read them: `createOrder` doesn't destructure them, and `Order.create` computes `finalTotal`). The `order_placed` analytics value is now the server's `order.total`.
- **Fee, as asked by the founder:** the fee is calculated server-side only (`Order.calculateDeliveryFee`, from the submitted dropoff point, which is now the confirmed point). The amount charged is always the DB `order.total`: card initialize (`paystackService`) and saved card (`paymentController`) both read it from the order; cash takes no amount from the app. So no backend or pricing change was needed.
- **react-native-maps in the 1.1.0 native build:** confirmed from the EAS logs of the only 1.1.0 iOS build (build 3, commit 7efbdd3), whose package.json and TrackingScreen already use it. Safe to ship as an OTA on runtime 1.1.0.
- **Not done (founder decision F):** the confirmed point is not saved back to the saved address. Saved addresses' coordinates were geocoded at save time and never confirmed, so they can be wrong too: FI-283 (later fix: a confirm-pin step in AddressScreen).
- **Tests (local, jest-expo):**
  - New `dropoffPoint.test.js` (pure rules), `CheckoutDropoff.test.js` (16 flows: saved coords, permission refused, typed + moved pin, typed unmoved, cancel, a new lookup after a cancelled pin starts from its own point, saved without coords, not found + Edit / dismissed / current location / permission refused / no fix, draft re-link, draft landing after the default address, edit after picking), `PaymentScreenServerTotal.test.js` (7: loading, server figures with Premium, no discount row, failure + Try again, empty answer, no real total, Pay), `FlashContextPlaceOrder.test.js` (1).
  - Full user-app suite: 39 suites / 342 tests passed (339 passed twice in a row before the last three tests were added) (it was 35 / 283 before; earlier on this branch one run caught the pin-reset race fixed in `DropoffPinModal`). CI does not run the mobile tests (its mobile job only installs dependencies), so these local runs are the test evidence.
  - Not tested on a phone: the map, the pin and Apple's geocoder were checked only through mocks. Worth a TestFlight check after the OTA.
- **Ship:** customer OTA, runtime 1.1.0, `eas update --environment production`, published by the founder after merge. No backend deploy needed.
- **Docs merge note:** #137 merged first. Main was merged into this branch; FOUND_ISSUES merged on its own, and both WORKLOG entries are kept (docs only).

## 2026-12-18 — Service area, second change: homes north of Motherwell and the Despatch strip (`launch/service-area-north-fix`, founder-approved)
- **Why:** the founder asked for a check of the merged polygon (#136) against the full Motherwell boundary and the strip next to Despatch.
  - **Motherwell itself was fully inside** (0 of 227,852 sample points outside).
  - **FI-281 (High):** #136's north edge cut off 56 OSM-mapped buildings just north of Motherwell (Ward 56) that the old box covered. I had checked only for named places, not buildings.
  - **FI-282 (Low):** the straight edge across Despatch's bulge left a strip in neither area, where two streets on our side end.
- **Changed:** `geoBoundary.js`, from 17 to 42 vertices, every one sourced.
  - Vertex 17 becomes three: (-33.76, 25.55) is the old box's north-west corner; (-33.76, 25.6217171) uses Motherwell's easternmost boundary point; (-33.7699753, 25.6217171).
  - Vertices 11-15 become Despatch's 28 consecutive boundary points (OSM way 1020410004, ring points 35-62), generated from the downloaded geometry rather than typed.
  - `NMB_BOUNDS.maxLat` is -33.76 again.
  - No other code changed: the refusal log, the message and the controllers are as in #136.
- **Verified:**
  - `geoBoundary.test.js` additions:
    - three of the cut-off homes and both street ends are now inside;
    - Salnova and a Coega-area building are outside;
    - the Despatch edge must be exactly ring points 35-62, in order;
    - the old-box grid now covers everything except its Coega corner, and a second grid proves that corner is out.
  - The two tests that used Despatch boundary points as "outside" now use streets inside Despatch (Holland Street, Church Street), because boundary points are now edge points.
  - Run outside the repo against the branch file:
    - Despatch: 0 of 70,047 interior points in the area.
    - KwaNobuhle: 0 of 92,129.
    - Motherwell: all 48 boundary points inside.
    - The only buildings the old box covered that are still outside are the 18 around the Coega hamlet and Salnova (intended).
  - Exact suite counts are in the PR.
- **Ships:** merge → backend deploys. No app change.

## 2026-12-18 — Service area: a sourced polygon instead of the box (`launch/service-area-polygon`, founder-approved plan, decisions A–D)
- **Why:** a customer in Fernglen was refused. The old box's west edge (25.55) left out the whole western city: Fernglen is at 25.5475 (OSM node 26155017), and Bethelsdorp, Missionvale, KwaDwesi, Westering, Framesby, Cleary Park, Booysen Park and others were all outside. Its north edge (-33.76) also took in the Coega hamlet. Rejected orders are not stored or logged, so which coordinate the app sent can't be known; Fernglen is outside either way.
- **Changed (backend only):**
  - `geoBoundary.js`:
    - `SERVICE_AREA_POLYGON`: 17 vertices, each with its source. Sources are the founder-confirmed old box, OSM boundary nodes (Despatch, Motherwell) or a street, or a Nominatim place box labelled "approx … not a surveyed boundary" (founder decision B).
    - A dependency-free ray-casting `pointInPolygon`.
    - `isWithinNelsonMandelaBay(lat, lng)`, with the same signature, message and input handling.
    - `NMB_BOUNDS` is now the polygon's outer box. Pickup constants are unchanged.
  - Area decisions:
    - Greenbushes and Kuyga are in (decision A).
    - The sea side is unchanged (decision C, FI-280).
    - Kariega, KwaNobuhle, Despatch, the Coega hamlet, Kragga Kamma Game Park and Seaview are out.
  - **Refusal log (founder request):** `orderController.createOrder` and `driverController.setOnlineStatus` now log one line per refusal, e.g. `[ServiceArea] refused order dropoff ~-33.80,25.47`.
    - The point is rounded to 2 decimals (~1 km).
    - There is no user id, driver id, name, phone or address.
    - Unusable input is logged as "(no valid coordinates)" and never echoed.
    - Privacy note: log lines carry a timestamp, so someone with log access could link a refused go-online to the one driver who tried at that minute, placing them within ~1 km. Raised with the founder on 2026-12-18 and judged low risk, since it is less precise than the driver locations already stored. The founder can still ask for the driver line to be dropped.
- **Effect on drivers:** drivers can now go online anywhere in the new area, including from home in the western suburbs (refused before). Drivers in Kariega or Despatch are still refused. Drivers already online are never re-checked, and matching is unchanged.
- **Not changed:** pickup (still one store, FI-094), pricing, delivery fees, driver pay, payments, the apps, the database.
- **Verified:**
  - New `tests/unit/geoBoundary.test.js` covers:
    - `pointInPolygon` on a square and a concave L;
    - every vertex has a source, no edges cross, the polygon is frozen;
    - 42 sourced places inside and 11 outside;
    - a grid showing everything the old box covered south of -33.77 is still covered;
    - bad inputs;
    - the log line's rounding and format.
  - New `tests/unit/serviceAreaRefusal.test.js`: a Fernglen order is accepted, a Despatch one gets 400; a Bethelsdorp driver goes online, a Kariega one gets 403; each refusal logs one rounded line with no ids or address.
  - Outside the repo, the shipped function was run over the full OSM shapes. None of 70,047 sample points inside Despatch and none of 92,129 inside KwaNobuhle are in the area. Only the Despatch nodes the polygon shares count as "in", which is edge ambiguity.
  - Exact suite counts are in the PR.
- **Open:**
  - FI-278 (checkout uses GPS silently; a money issue; the customer-app fix is the next PR, decision D).
  - FI-279 (`stores.service_area_bounds` is never read).
  - FI-280 (the sea is inside; the Coega SEZ is unverified).
- **Ships:** merge → backend deploys. No app update is needed: the apps show the server's message as before.

## 2026-12-17 — Coming-soon products, PR B (`launch/coming-soon-products`, founder-approved plan D1–D5)
- **Why:** stores want to show upcoming items before they can be sold. The schema change (v49, `flash_inventory.coming_soon`) shipped alone in #133 and was applied to production by the founder on 2026-12-17 at 01:02 SAST. This PR is the code that uses it.
- **Server (the real gate):**
  - **Catalog (D2):** `GET /api/inventory` and `/:id` never return a coming-soon product unless the client asks (`?include_coming_soon=1`, or `?coming_soon=only`), so app versions released before this never see one. When asked, coming-soon products come after available ones, with no stock information. The list is capped at 100 per request (D4, FI-274).
  - **Ordering:** `Order.create` refuses a coming-soon item under the same product-row lock it already takes: 400 `ITEM_UNAVAILABLE`, reason `coming_soon`. The whole basket is refused and no stock is taken.
  - **Payment start:** card, saved card and cash each refuse an order holding a coming-soon item with 409 `ITEM_COMING_SOON`, before Paystack is called (founder-approved payment-logic change). The check only reads the caller's own order.
  - **Webhook: unchanged.** A Paystack webhook for an order whose payment started before any switch is handled exactly as today, with no refund or cancel logic added. With D1 and D5 that window can't open.
  - **Store switch:** `PATCH /api/store-inventory/:id/coming-soon` is the only way the flag changes. It locks the store row (switching on only), then the product row. It refuses with 409 `PRODUCT_IN_CHECKOUT` while the product is in a `payment_pending` order (D1), and with 409 `COMING_SOON_LIMIT` at 100 per store, deactivated ones included (D4). Paid orders are never affected.
  - **Adding a product (D3):** with a description, several sizes with starting stock, and `coming_soon`. The limit is checked before the photo upload and again under the store lock; a refusal under the lock deletes the upload.
  - **Readiness:** reads use `to_jsonb(row) ->> 'coming_soon'`, so nothing breaks if v49 is rolled back. Writes check the column fresh and answer 409 `COMING_SOON_NOT_READY` without it. The portal list sends `coming_soon_ready`, `coming_soon_limit` and the store's real `coming_soon_count`.
  - **Admin panel (D5):** `coming_soon` is visible but read-only, and dropped from create and edit payloads.
  - **FI-273 fixed:** store photo upload problems are a 400 with a clear message, not a 500.
- **Store portal:** the add form now has a description, several sizes (each once) with starting stock, and up to 5 photos, checked in the browser (JPG/PNG, 10 MB, at most 5). The first photo goes with the product and the rest follow one by one; a later photo that fails says "Product added. 1 of 3 photos didn't upload: … Add it under Photos." A "Coming soon" tick box, a COMING SOON label, a store-wide count, and a "Mark as coming soon" / "Make available now" button with a confirmation (stock per size, plus a sold-out warning at zero stock) appear only when the backend says it is ready.
- **Customer app:** asks for coming-soon products and up to 100 products (it previously got 20, FI-274). A COMING SOON label on the Home card, coming-soon products after the available ones, and a "Coming soon" chip while there are some. The product screen shows photos, description and sizes, with a disabled "Coming soon — can't be bought yet" button. `addToCart` refuses one, and a checkout refusal marks the cart line "Coming soon".
- **Verified:** see the PR for exact counts.
  - Backend unit and integration suites run on the local Docker test DB.
  - The new `comingSoonProducts.test.js` (21 tests) uses real HTTP and a real JWT against real Postgres, with Paystack spied and never called.
  - Customer app jest: 35 suites, 283 tests.
  - The portal tests run in CI.
- **Not verified:** anything on a real iPhone or in a real browser against production (checklist in the PR).
- **Also in this PR:** `PROD_MIGRATIONS.md` rows for v46 (from the founder's step E record in #109), and v47 (the row was missing) and v48. No step E record was ever posted for v47 or v48, so those rows give only what is known: the ledger sha and `applied_at`, the backups in the founder's folder, "not recorded at the time" for readiness and advisor, and the after-the-fact confirmation from v49 step A. The AFTER fingerprints were re-checked against the committed baselines (`934589c`, `bb857da`, `6bed149`).
- **Open:** FI-274 (paging past 100), FI-275 (the portal shows only the newest 25 products), FI-276 (a flaky integration test), FI-277 (the portal's dependency audit: 3 critical, 5 high; CI hides it with `continue-on-error`).
- **Ships:** merge → backend deploys (the portal shows the switch only when `coming_soon_ready`) → founder tests the portal → customer OTA, runtime 1.1.0, `--environment production`.

## 2026-12-16 — Extra inboxes for admin alert emails (`launch/admin-alert-extra-emails`, founder-approved)
- **Why:** every admin alert goes only to the `admins` table email, and that inbox is unavailable until a Google subscription is renewed. The admin account must stay unchanged.
- **Change:** `getAdminEmails()` (`services/emailService.js`) adds the optional `ADMIN_ALERT_EXTRA_EMAILS` (comma-separated).
  - Admins come first, then the extras, de-duplicated ignoring case.
  - Invalid values are ignored with a warning that gives a count, never the value; it's logged once per value.
  - If the admins lookup fails or finds nobody, alerts still go to the extras.
  - Unset: exactly the old list.
- **Coverage:** all seven admin alert functions use `getAdminEmails()`: `sendReturnAwaitingReviewEmail`, `sendSosAlertEmail`, `sendOrderEscalationEmail`, `sendPaymentAlertEmail`, `sendOrderMissedEmail`, `sendMarketingLeadEmail` and `sendAdminAlertEmail`. Nothing else emails admins. (`Boost.js` reads an admin's email as the payer for a Boost charge, not an alert; unchanged.)
- **Also FI-203 (privacy):** the "sent" log lines now give the recipient count, not the addresses. Otherwise the new address would have appeared in Render's logs on every alert.
- **Unchanged:** login, admin accounts, customer/driver/store emails, money logic.
- **Verified:** new `adminAlertExtraEmails.test.js` (37), including each of the seven functions sending through the Resend API path with the extra, unset, and a failing admins lookup. Full backend suite on the local Docker test DB: see the PR.
- **Ships:** merge → backend deploys → founder sets `ADMIN_ALERT_EXTRA_EMAILS` on Render (restarts the service). No migration, no app update.

## 2026-12-16 — Free first month for drivers, PR 1 of 2 (`launch/driver-free-month`, founder-approved plan)
- **Found while planning:**
  - Since #102 (decision 6) nothing checks a driver's plan: not at go-online, order listing, accept or auto-match.
  - The purchase endpoint answers 410, and the plan screen is hidden because selling plans in the iOS app likely falls under App Store 3.1.1.
  - So a plan check after 30 days would lock every driver out.
  - The founder approved two PRs. This one starts the clocks; PR 2 (the plan check, a way to pay, the reminders) waits for the payment-model decision (FI-270, due before about day 20).
- **What changed:**
  - **The grant.** One transaction locks the driver row and grants the free month only to an approved driver with no `driver_subscriptions` row at all. It goes through `activateDriverPlan` (new optional `{ price }`), creating a `monthly`, R0, unlimited, 30-day row marked `FREE_TRIAL`.
  - **When it's granted:** right after approval (`Admin.updateDriverStatus`, both approval paths), with `GET /api/drivers/me` as the fallback. That covers drivers approved before this shipped, from their next app open.
  - **The switch.** `driver_free_month` is on with no row; turn it off with `FEATURE_DRIVER_FREE_MONTH=off` plus a restart. The admin panel can't show it until a CHECK migration (FI-269).
  - **Money.** Revenue and the paying-subscriber counts exclude `FREE_TRIAL` and `TEST_MODE_GRANT` (FI-271). A new "On the free first month" count appears on the Finance dashboard. A free month never blocks account deletion.
  - **Unchanged:** Paystack, refunds, reconciliation, wallets and payouts (none read the table).
  - **Driver app:** the dashboard line "Free month: X days left (ends …)", in SAST, plus one background profile read after sign-in.
- **Verified:**
  - Backend, full suite on the local Docker test DB: 116 suites, 1845 tests passed.
    - The new integration test: ten simultaneous grants make one row (three with the lock removed); the money queries with real rows; deletion; the switch.
    - One earlier full run had `unpaidStockHold` fail with database connection timeouts. That file passed alone (28/28), and the next full run passed.
  - Driver app: 16 suites, 144 tests passed; lint 0 errors (3 warnings, all in code unchanged from `main`).
- **Not verified:**
  - Anything on a real iPhone (the checklist is in the PR).
  - How many approved drivers in production have no plan history (production isn't checked from here).
- **Rollout:** merge → backend deploys → driver OTA (1.0.1). The customer app needs no update; there's no migration.

## 2026-12-12 — Notifications, tracking and navigation (`launch/g-c-notifications`, PR G-C, founder decisions F1–F3)
- **Eight commits, for review one at a time.** Each commit message lists what changed and why.
  1. FI-257: every `jwt.verify` pins HS256.
  2. G6 backend: Expo sending with batches of 100, a 10 s timeout and retries only without an answer (FI-210); per-type TTLs; `collapseId` for order updates and offers only; receipts read by the new `push-receipts` cron; dead tokens cleared; logout clears only this phone's token (E6); the right people told (no double "preparing", re-offers after a hand-back, a cancel tells the driver).
  3. FI-262: matching and offers skip drivers silent for 25 minutes (F1); the "Still taking orders?" reminder inside the connection-lost job, 07:00–19:00 SAST, restart-safe with no record (F2).
  4. Driver app: one shared session refresh (FI-209); a 401 on the retry signs out, 409/429/5xx don't (F3, FI-260); a socket that reconnects after token expiry (FI-022); a 45 s fallback for offers (FI-023); the background task refreshes (FI-019); a 5-minute foreground heartbeat.
  5. Customer app: Tracking and Chat reconnect after token expiry; one 30 s fallback poller (FI-023).
  6. Both apps: pushes shown while the app is open (unless the screen already shows it live); taps open the right screen; one registration; the E7 "Notifications are off" banner; D5 hides the Notifications screens.
  7. FI-028 (D4): driver phone and location only from `driver_assigned` to `delivered`; G5 navigation (address fallback, return labels, full drop-off address).
  8. Docs.
- **No per-store hours exist.** The reminder follows the global 07:00–19:00 SAST rule (`operatingHoursService`).
- **Rollout:** merge → backend deploys → driver OTA (1.0.1) straight away (a parked driver on the old app would leave matching after 25 minutes) → customer OTA (1.1.0). No native build, no migration.
- **Verified:**
  - Backend, full suite on the local Docker test DB (127.0.0.1:55432): 114 suites, 1807 tests passed. It includes the new integration test running the reminder SQL over two hours of ticks.
  - Driver app: 15 suites, 130 tests passed; `expo lint` 0 errors and 3 warnings, all in code unchanged from `main`.
  - Customer app: 32 suites, 262 tests passed.
  - Mutation checks: the FI-257 HS512 cases, the order-offer tests, the driver session tests and 4 of 7 navigation tests fail on the old code.
- **Not verified:** a real iPhone (the checklist is in the PR) and real Expo delivery (Expo is mocked in tests).
- **Recorded, not fixed:** FI-264 (`last_seen_at`), FI-265 (customer notification switches do nothing), FI-266 (no delivery note), FI-267 (no inbox), FI-268 (receipts in memory). `CRON_JOBS.md` was missing `cancelled-order-payments`; added.

## 2026-12-12 — Reset clears the sign-in lock; general limit per account (`launch/c1b-limits`, PR C1b, founder decisions FI-251 / FI-250)
- **FI-251, option 3:** a successful password reset clears that account's sign-in lock.
  - Covers customers and drivers, through the app API or the emailed page.
  - `clearSignInLock` in `rateLimiter.js` uses the login route's own key (express-validator `normalizeEmail()` on the stored email), called by both reset services after the commit.
  - Only the per-account lock is cleared; the per-IP counters stay.
  - Best effort: a failure is logged by role only.
- **FI-250: the general `/api/` limit.**
  - A genuinely signed customer/driver token counts against its account: customers 300, drivers 600 per 15 minutes. The signature check is `verifyAccessTokenSignature`: `JWT_SECRET`, HS256 pinned, from #127's FI-256 fix.
  - A token expired up to 15 minutes ago still counts against its account; older ones don't.
  - Everything else counts against the IP, 600 per 15 minutes: no token, forged, `alg: none`, other algorithm, other roles, admin/store tokens.
  - A 429 says "Too many requests. Try again in X minutes." with code `RATE_LIMITED`.
  - Unchanged: the webhook/location skips; the admin, store, order and other limiters.
- **Numbers:**
  - Customer: an app open was about 25 requests in 3 minutes (founder). Tracking polls every 10 s (90 per 15 min), payment confirmation every 4 s for 90 s (about 23). A heavy 15 minutes is about 150–200, so 300 is about 1.5–2x.
  - Driver, busiest 15 minutes (estimated from the code; location pings are not counted):
    - dashboard load 4–5 requests, about 5 times, about 25;
    - a fetch per new-order broadcast, about 15–50 in a busy period;
    - pull-to-refresh about 10 x 5 = 50;
    - a delivery's 5 status changes, each followed by a reload, about 30, plus a proof photo and photo reads, about 4;
    - chat about 17;
    - earnings and profile about 5;
    - the G4 fallback poller (planned), up to about 45 at one poll every 20 s while the socket is down.

    That comes to about 200–230, so 300 left too little room, and drivers get 600 (about 2.6x).
- **Ships as:** a backend deploy only. No app update (the apps already show the C1 message from `Retry-After` / `retryAfterSeconds`). No migration.
- **CodeRabbit on #128 (fd3298c), docs only, no code change:**
  - Inline (Minor, `IOS_RELEASE.md`): with `--environment production` the `.env` is ignored, so the Sentry DSN must be in EAS. Confirmed: the last update bundles of both apps contain no DSN (FI-263, High). §6 now lists each variable both EAS projects need, with its visibility.
  - Architecture: the Apple 500 point added to FI-255. The driver app throwing away a renewed session when the retried request fails is real, and wider than a 429: FI-260 (High, login, pre-existing), to be fixed with FI-209 in G-C D3. Logout refused by an exhausted account budget: FI-261. Matching doesn't check whether an online driver is still there: FI-262.

## 2026-12-12 — Login limits per account and per IP (`launch/c1-login-limits`, PR C1, founder decision E2 + addition 3)
- **Why:** one counter covered every `/api/auth/*` route: 10 requests per 15 minutes per IP, including `/refresh` and `/logout`. Every signed-in phone refreshes about every 15 minutes, so people sharing an IP used up each other's budget. Meanwhile a single account had no limit of its own.
- **Backend (`rateLimiter.js`, `authRoutes.js`, `server.js`, `emailLinkPages.js`):** the `/api/auth/` limiter is gone. Each route now has its own limits.
  - Sign-in: 5 wrong passwords per account (role + normalised email) plus 50 failed sign-ins per IP, per 15 minutes. Only a 401 counts; successes and correct-password refusals (403) don't.
  - Apple/Google: per IP only.
  - Register, verify, reset, the emailed-link page POSTs, forgot and resend: 20 per IP per 15 minutes. Forgot and resend also get 5 per email (keyed whatever the email, so nothing shows whether an account exists).
  - `/refresh`, `/logout` and accept-terms: no auth limit (the general 100 per 15 minutes still applies).
  - A 429 says "Too many attempts. Try again in X minutes." with the real time left, plus `code: 'RATE_LIMITED'`, `retryAfterSeconds` and Retry-After. The emailed-link page shows the minutes.
- **Lockout (addition 3):** the per-account lock is a fixed 15-minute window from the first sign-in attempt for that account that reaches the limiter (a non-401 is taken back off the count, but its window stays, so a lock can be shorter than 15 minutes, never longer: FI-254, from CodeRabbit). It is never permanent, and refused attempts don't extend it (a 429 isn't counted). "Forgot password?" uses separate counters, so it works while sign-in is locked. Tested. Caveat recorded as FI-251: someone who knows the email can re-lock it every 15 minutes.
- **Apps:**
  - `services/api.js` (both) turns a 429 into code `RATE_LIMITED` with the minutes left. Minutes come from the server text, else `retryAfterSeconds`, else the Retry-After header.
  - Customer: a 429 on `/auth/refresh` keeps the tokens and says "Try again in X minutes" instead of "Couldn't connect".
  - FI-252 fixed (found during C1): a wrong password on login/Apple/Google went down the refresh/logout path. The customer app showed nothing, the driver app showed "SESSION_EXPIRED". It now shows "Invalid email or password".
  - Not changed here: the driver app's refresh still logs out on any failure (FI-209, G-C D3).
- **Docs:** `IOS_RELEASE.md`:
  - every `eas update` has `--environment production` (loads the `EXPO_PUBLIC_POSTHOG_*` EAS variables);
  - §4 sets `EXPO_PUBLIC_API_BASE_URL` before `eas submit` (FI-248), and §3 before `eas build`;
  - a note that any eas command that reads the app config may need it.

  `TESTING.md` mentions the flag too.
- **Tests:** backend `npm test` 104/104 suites, 1,656/1,656 tests (unit and integration on the local test DB). `authLimiterOnce.test.js` was rewritten for C1. It covers:
  - 5 then locked, from any IP, with the real minutes;
  - never permanent, and refused attempts don't extend the lock;
  - forgot works while sign-in is locked;
  - case and Gmail-dot variants share a key, and roles are separate;
  - successes and 403s don't count, and 50 per IP;
  - refresh, logout and accept-terms are never limited;
  - 5 per email and 20 per IP on email routes.
  `driverPasswordReset`, `emailLinkPages` and `clientIp` were updated to the new numbers.
  Customer app 27/27 suites, 227/227. Driver app 9/9, 71/71 (new `apiSignInAnswers.test.js`). Driver lint: 0 errors, 3 old warnings.
- **Not verified:** a real lock on a real phone against the deployed backend.
- **Ships as:** backend deploy on Render, then an OTA for both apps (customer runtime 1.1.0, driver runtime 1.0.1). No migration.
- **Recorded:** FI-250 (general 100/15 min per-IP limit, shared IPs), FI-251 (re-locking; options), FI-252 (fixed), FI-253 (counters in memory: a restart clears them; with FI-030), FI-254 (the window can start before the first wrong password).
- **CodeRabbit (1 review, 2 Minor inline):** FI-254 recorded (the window starts at the first attempt, not the first 401; the lock is shorter, never longer; on the re-review, the count can also be slightly off across a window boundary, so no exact "5 per window" claim). The wording was corrected in the comment, the WORKLOG and the PR. `IOS_RELEASE.md` §6: the `.env` advice was wrong with `--environment production` (Expo's docs: only the EAS environment's variables are used). Rewritten to point at the production EAS variable. Architecture notes: FI-255 recorded (a rejected Apple credential returns 500, so it isn't counted by the sign-in limit); the local-IPv6 note is FI-247.
- **Re-review (2 more rounds):** docs only, except **FI-256 (High, security)**: `logout` trusted an unverified token (`jwt.decode`), so anyone could set any driver offline, and C1 had raised its per-IP rate.
  - **Fixed with founder approval:** a genuine signature is now required (`verifyAccessTokenSignature`: `JWT_SECRET`, HS256 pinned, expiry ignored), and a failed check changes nothing.
  - **Tests:** `logoutVerifiesToken.test.js` (9; mutation-checked: 4 fail with the old `jwt.decode`).
  - FI-257 recorded: the other `jwt.verify` calls don't pin algorithms.

## 2026-12-11 — Server address guard for both apps (`launch/c2-api-address-guard`, PR C2, founder decisions E3/E5)
- **Why:** a driver-app OTA was published without `EXPO_PUBLIC_API_BASE_URL`. `eas update` doesn't read `eas.json` build profiles, so `services/api.js` fell back to `http://localhost:3000` and every driver login failed (FI-118).
- **Publish guard:** new `services/apiAddress.js` (both apps; plain CommonJS so Node and the bundle share it). `app.config.js` calls `assertPublishableApiAddress(process.env)`: unless `NODE_ENV` is `development` (`expo start`) or `test` (jest), it stops with `[Flash] Stopped: …` and the exact command to fix it when the address is missing, not https, local (localhost, 127.x, 10.x, 172.16–31.x, 192.168.x, .local) or not `https://api.flashdelivery.co.za` (another https server needs `FLASH_ALLOW_NON_PRODUCTION_API=true`). Works for `eas update` because `expo export` sets `NODE_ENV=production` before reading the config (`@expo/cli/build/src/export/exportApp.js:117-121`); `eas build` passes from the `eas.json` profile env. `runtimeVersion` (policy `appVersion`) and `version` are unchanged.
- **Runtime:** `api.js` (both apps) and the driver background location task resolve the address through the same module. A release bundle never uses localhost or the old Render fallback (`flash-app-hplc.onrender.com`, removed): without a usable address it uses the production one and reports `api_address_problem` to Sentry (no address or personal data). Development keeps `http://localhost:3000` / LAN addresses.
- **Ships as:** OTA for both apps (customer runtime 1.1.0, driver runtime 1.0.1). No backend change, no migration.
- **Verified:** local `npx expo export --platform ios` for both apps: without the variable it stops (`[Flash] Stopped: EXPO_PUBLIC_API_BASE_URL is not set.`, exit 1, nothing written); with `https://api.flashdelivery.co.za` it exports (exit 0); `http://localhost:3000` and the old Render address also stop. Customer jest 27/27 suites, 221/221; driver 8/8, 63/63; driver lint 0 errors. CI green on #126.
- **CodeRabbit (1 review: 3 Minor inline, 2 architecture notes):** none in the fix categories; recorded FI-246 (port range), FI-247 (local IPv6 forms), FI-248 (`eas submit` now needs the variable in the terminal; runbook line proposed), FI-249 (the E3 Sentry report depends on the DSN being in the bundle).

## 2026-12-11 — Driver forgot password, "Forgot your email?" help (`launch/g-b-driver-password-reset`, PR G-B, plan G2 / D1)
- **Why:** drivers had no way to reset a forgotten password, and neither app explained what to do about a forgotten email.
- **Schema, v48 (additive; the founder applies it to production with steps A–E and a second review BEFORE this PR is merged, founder 2026-12-11; split into the migration-only #125, which merges and is applied first, then this PR is rebased onto it):** new `driver_password_reset_tokens` (id, driver_id → drivers ON DELETE CASCADE, token_hash = sha256 hex with a CHECK and UNIQUE, expires_at, used_at, created_at), index on driver_id, RLS on, no policies, nothing for anon/authenticated. BEFORE `4bcf5794…` (v47 AFTER), AFTER `f199d6f3…`; file sha `ca514574…`, rollback sha `dce1c131…`. Computed per PROD_MIGRATIONS §4 in a `--network none` postgres:17 container: change = 6 statements, re-apply no-op, wrong sha refused, rollback returns to BEFORE. `schema_check.sh` PASS. Locks: SHARE ROW EXCLUSIVE on `drivers` (the foreign key) for milliseconds.
- **Backend:** `POST /api/auth/driver/forgot-password` (always `{ success: true }`; one fresh link, older ones deleted; only the sha256 stored; email sent in the background) and `POST /api/auth/driver/reset-password` (10-character minimum; single-use spend in one transaction; bcrypt 12; revokes `refresh_tokens` with `role = 'driver'` only). New `services/driverPasswordResetService.js`, `sendDriverPasswordResetEmail` (link only, no code), and `GET/POST /driver/reset-password` pages in `emailLinkPages.js` (customer pages unchanged). Same `authLimiter` (via `/api/auth/` and the page POSTs). Driver links live in their own table, so a customer link can never reset a driver or the other way round. Nothing logs the email, the token or the link (request-log redaction already covers `?token=` on every path).
- **Apps:** driver app: "Forgot password?" on sign-in, new `app/auth/forgot-password.js` (same look as the customer screen). Both apps: `components/ForgotEmailHelp.js`, a "Forgot your email?" link opening static help (try your sign-up email or Sign in with Apple; otherwise email support, who confirm who you are first). Nothing is looked up or shown.
- **Tests:** backend `npm test` 104/104 suites, 1,643/1,643 tests (unit + integration on the local test DB, v48 applied by `npm run test:db:migrate`); new unit `driverPasswordReset.test.js` (27) and integration `driverPasswordReset.test.js` (12): full flow, unknown email, expired/used/replaced links, cross-account-type both ways, sessions revoked (driver role only), race (one winner), rate limit, no secrets in logs. Mutation-checked: dropping the role filter or the single-use condition fails the tests. Driver app jest 7/7 suites, 36/36; driver lint 0 errors (3 old warnings); customer app 26/26 suites, 194/194; iOS `expo export` bundles for both apps.
- **Not verified:** a real email arriving and the page on a real phone; v48 on production (the founder's steps A–E).
- **Ships as:** v48 on production (founder) → merge → backend deploy on Render → OTA for both apps (customer runtime 1.1.0, driver runtime 1.0.1).
- **Recorded:** FI-235 (customer and store-portal reset tokens are stored raw: hash them too, per the founder), FI-236 (forgot password misses Google-created accounts whose Gmail address has dots). FI-203 (every email send logs the recipient) still applies to the driver email.
- **CodeRabbit (1 review: 6 inline, 2 outside the diff, 7 architecture notes):** fixed 1 (privacy/login): with no email transport, `sendEmail` printed the recipient and the body (a live reset link) and reported success even in production; now it throws in production without printing either, and the console fallback is development only (FI-244; every caller already catches; tests for both). The rollout-order note (step D needs v48 on `main`) is resolved by #125. Recorded the rest: FI-237 (SMTP `requireTLS`), FI-238 (access tokens live up to 15 min after a reset), FI-239 (refresh-rotation race), FI-240 (two live links under concurrent requests), FI-241 (forgot screen double submit / shown email), FI-242 (**High, must fix before public launch:** driver emails are never verified at sign-up), FI-243 (old link cancelled before the new email is accepted); FI-236 covers the Gmail-dots finding.

## 2026-12-11 — Rows that fit at Larger Text, plain-words order status (`launch/g-a2-large-text-rows`, PR G-A2)
- **Why:** found on a real iPhone with Larger Text after #122: on the customer Orders screen the status badge was pushed off the right edge of each card and clipped. Cause: the order-number `<View>` had no flex, so a long "Order #FLASH-…" took the whole row. React Native text with the default `flexShrink: 0` is measured at the full row width, so anything beside it overflows.
- **Orders card:** the number column has `flex: 1, minWidth: 0` and a right margin, and wraps (not capped at 2 lines, so the number is never cut). The badge and the total never shrink. From font scale 1.3 (just below iOS xxxLarge, about 1.35) the badge goes under the number and the total under the item count. The status shows in plain words ("Awaiting payment", "Cancelled", "Delivered") from the new `services/orderStatusLabel.js`. No shared map existed (OrderStatusScreen has step labels only); display only.
- **New `hooks/useLargeText.js` (both apps):** `useWindowDimensions().fontScale >= 1.3`; re-renders when the text size changes.
- **Sweep (both apps):** every row with text beside a badge, price, button or icon was checked; the full list of rows checked and fixed is in the PR. The fixes: text `flexShrink: 1` and badge/price `flexShrink: 0` (no change when things fit), `flexWrap` on badge and chip rows, and a stacked layout only at large text where two things can't share a line on an iPhone SE (Orders, Store Credits, Product footer, Saved Cards, OrderStatus items, driver Earnings history (the same bug as Orders), driver dashboard order/payout rows and trust request buttons, driver Profile documents, and the "Try again" notice in both apps). The SOS button beside "Active Delivery" can no longer be pushed off.
- **Not changed:** no logic, payment, order-state, backend or dependency changes; `supportsTablet` and orientation unchanged.
- **Tests:** customer 26/26 suites, 192/192 tests (new: OrderStatusLabel incl. every backend state, OrdersCardLargeText). Driver 6/6 suites, 30/30 (new: EarningsLargeText). The layout tests fail when the flex rules are removed. Driver lint 0 errors (3 warnings, all already on main). Note: React Native's jest mock reports font scale 2, so the other screen tests now render the large-text layouts; only styles differ.
- **Not verified:** the test renderer does no real layout, so the tests check the layout rules, not pixels. Needs a real-iPhone check (largest Larger Text, iPhone SE width); checklist in the PR.
- **Ships as:** OTA for both apps (customer runtime 1.1.0, driver runtime 1.0.1). No backend deploy, no migration.
- **Recorded:** FI-233 (big amounts in small stat boxes wrap mid-number at the largest sizes; not clipped), FI-234 (Premium (hidden on iOS) and the driver plan screen (unlinked) were not swept).

## 2026-12-11 — Offline-friendly screens, every-iPhone layout, animated splash (`launch/g-a-offline-screens-splash`, PR G-A, Prompt G: G1, G3, G7)
- **Why:** Prompt G, PR G-A. A bad connection produced stacked raw error popups (and a Feed load-more loop); some screens were cut off by the notch, the keyboard or Larger Text; signed-in customers never saw the animated splash.
- **G1 (both apps):** new `services/networkError.js` (`isConnectionError`, `friendlyMessage`, `alertOnce`: never two alerts at once, `alertActionFailed`: no alert for an expired session), `components/LoadError.js` (a full "Try again" state and a small notice), `hooks/useRetryOnReturn.js` (one quiet retry when the screen or app comes back, only after a failure). The driver `fetchWithTimeout` now tags errors `code` `TIMEOUT`/`NETWORK` like the customer app (messages unchanged). Failed loads show a state or notice instead of an alert, or instead of looking like real empty data (credits R0.00, no premium, no bank account, no documents). Action failures show one friendly alert. SOS alerts always show. Payment calls are unchanged; PaymentScreen and the driver plan screen (unreachable, FI-224) were not touched.
- **G3:** safe-area headers instead of fixed 56–72 pt (driver: dashboard, earnings, profile, bank, chat, settings, register, onboarding, terms; customer: Settings, Address, and the top of Login/SignUp/Forgot/Reset); keyboard handling (customer: Checkout, Profile, Sizing, Chat offset, Feed, Address field remount fix; driver: dashboard code field, profile, bank, chat offset 90→0); driver Terms scrolls; long trusted-driver names truncate. Orientation and `supportsTablet` unchanged.
- **G7:** the customer `SplashScreen` is now a cold-start overlay for everyone (`App.js` `StartupSplash`), no longer an AuthStack route (so it is never shown twice). It fades only after the intro AND the session is ready, with a 5 s maximum, and honours Reduce Motion. The driver app has the same (`components/AnimatedSplash.js`, `StartupSplash.js`); `app/_layout.js` holds the native splash (`preventAutoHideAsync`, expo-splash-screen ~31.0.13 is already in the 1.0.1 binary) and hides it on the animated splash's first layout, with a safety hide and an ErrorBoundary hide.
- **Driver test setup (D2):** devDependencies `jest-expo ~54.0.18`, `@testing-library/react-native ^13.3.3`, plus their required peers `react-test-renderer 19.1.0` and `jest 29.7.0` (the user app gets these as auto-installed peers; the driver app's `legacy-peer-deps` skips peers). The lockfile only adds packages, except the build-time `is-core-module` 2.16.2→2.18.0 (required by jest's resolver). `npm install --package-lock-only` leaves the lockfile unchanged.
- **Tests:** customer app 24/24 suites, 184/184 tests (new: networkError, useRetryOnReturn, FeedScreenOffline, StartupSplash, CodeRabbit122Fixes; PasswordHelpCopy now uses the safe-area jest mock). Driver app 5/5 suites, 27/27 tests (all new). Driver lint 0 errors (3 warnings, all already on main). `expo export --platform ios` succeeded for both apps. Backend (untouched): unit 88/88 suites, 1479/1479; integration 14/14 suites, 121/121 on the local test DB, stopped afterwards.
- **Not verified:** on a real iPhone (Display Zoom, Larger Text, iPhone SE, iPad compatibility mode). The phone checklist is in the PR.
- **Ships as:** OTA for both apps (customer runtime 1.1.0, driver runtime 1.0.1). No backend deploy, no migration.
- **Recorded:** FI-223 (Address sheet gap), FI-224 (dormant driver plan screen), FI-225 (customer native launch screen: in the next native build after Prompt H, which bumps the customer app to 1.2.0 / runtime 1.2.0).
- **Founder follow-up (2026-12-11):** the splash is shortened in both apps to about 1.25 s before the fade (400 ms logo fade/scale, 300 ms bar, 250 ms tagline, 300 ms hold, then a 300 ms fade); the 600 ms hold and the 1.05 pulse are gone. Unchanged: "intro done AND ready, max 5 s", the driver native-splash hand-off, the 6 s native fallback, Reduce Motion (800 ms still, 200 ms fade). The driver devDependencies (jest 29.7.0, react-test-renderer 19.1.0, is-core-module 2.18.0) are approved.
- **CodeRabbit (1 review, 10 findings: 2 Major, 8 Minor, all inline; none outside the diff):** fixed 3. (1) Cancel order crashed on an expired session (empty preview read) → spinner guard. (2) A return-retry could apply a stale "no active order" after an Accept, hiding the delivery card and SOS and clearing the tracked order id → reloads apply the active order only if no order action happened meanwhile. (3) Sizing retry replaced typed measurements → only untouched fields are filled. Regression tests fail without each fix. The other 7 are recorded as FI-226..231: six are display-only (FI-226..230), and **FI-231 is an open accessibility issue** (the splash can animate despite Reduce Motion if the setting answers after 150 ms).
- **CodeRabbit (2nd and 3rd reviews, 4 more findings):** fixed 2 in the driver dashboard. A reload's active-order answer is now applied only if it is the newest reload (an older retry can't overwrite the recovery reload after an Accept with no reply, which hid the delivery card and SOS) and the same driver is still signed in on the open screen (privacy: a reload finishing after sign-out could have shown the previous driver's pickup and drop-off addresses to the next driver on the phone). Regression tests fail without the fix. Recorded FI-232 (a handled trust request can reappear, display-only). Corrected this entry's wording for FI-231.
- **CodeRabbit (4th review, 2 architecture findings): both fixed.** (1) Privacy: `DriverContext.handleSessionExpired` now clears the cached active order (state and its stored id) like `logout()` does; before, after a session expiry the next driver on the phone could see the previous order's addresses if their first load failed (true on `main` too). No token or auth behaviour changed. (2) Only the newest dashboard reload updates the screen's state, so a superseded reload can't clear the failure notice (and its retry) while its order was discarded. Regression tests fail without each fix.
- **CodeRabbit (5th review, 1 inline + the same as an architecture note): fixed.** An older reload that had already passed the "newest?" check could pause (saving the active order, or loading available orders), then clear a newer reload's failure notice and stop the retry. Ownership is now re-checked after every wait, the available-orders write is guarded, and the notice flags are set before the wait. Two regression tests fail on the previous code.

## 2026-12-10 — A cancellation refunds the order's own payment even after a stray refund (`fix/fi-218-own-payment-refund`, PR #121 open, FI-218)
- **Why:** FI-218 (High, money, from CodeRabbit on #120). A refunded duplicate (stray) charge is filed under the same `order_id`, and the "already refunded?" check matched it, so a later cancellation never refunded the order's own payment (and the timeout push said "refund initiated"). Founder approved the plan (Prompt F) including the `adminRefund` guard.
- **Change (backend only, 3 queries):** `refundOrderPayment` keys its existing-refund check on the order's own `'paid'` payment (`payment_id`); `paymentReconciliationJob` `CANCELLED_ORDER_RETRY_CONDITIONS` (5-minute retry and `willRetryRefundAutomatically`) and `adminRefund`'s "cancellation refund attempted" guard count only refunds of that payment. Order lock, `'failed'` retryable, amounts/override, attempt cap and the stray-refund path unchanged. No schema change, migration or data change.
- **Tests:** new `tests/integration/ownPaymentRefund.test.js` (7, real local Postgres at 127.0.0.1:55432; 4 of them fail on `main`'s code); unit mocks updated plus 2 new cases. Backend unit 88/88 suites, 1479/1479 tests; integration 14/14 suites, 121/121 tests. Test DB stopped afterwards.
- **Not verified:** against real Paystack (mocked).
- **Recorded:** FI-221 (Low), the 5th-review wording note split out of FI-218.
- **Ships as:** backend deploy on Render on merge. Apps: nothing.
- **CodeRabbit (1 finding, shown twice: architecture row + outside-diff on line 141):** not money/double-charge/crash (admin email wording only), recorded as FI-222 and not fixed here.

## 2026-12-08 — Pre-TestFlight fixes E1–E8 (`launch/pre-testflight-fixes`, PR open)
- **Why:** the Prompt D read-only audit (2026-12-08) found these before TestFlight. Founder approved the plan with answers (E7 additive change in `paystackService.initializePayment` only; hidden-tab polling 60 s; saved-card already-paid 200; E6 trade-off accepted with an admin alert; integration tests on the local Docker DB).
- **E1 (backend):** `Order.create` sets `pickup_address` from the store row (`"<name>, <address>"`, else `FLASH_STORE_ADDRESS` "12B Mkele Street, Kwazakhele, 6205"). The app's value (today the placeholder "Store Address") is ignored. Returns unchanged.
- **E2 (backend + user app):** an already-paid order gets `200 { alreadyPaid, paid, awaitingWebhook: true }` from initialize and from charge-saved-card (plus `success: true`); Paystack is never called. The app goes straight to the order (`usePaymentConfirmation.markPaid`). Pay is disabled in "Still confirming" (`timeout`), enabled after "failed".
- **E3 (store portal):** new `hooks/useOrderPolling.js`: 20 s visible / 60 s hidden, immediate fetch on return to the tab, never overlapping (a refresh asked for meanwhile waits and runs once). New pending orders are highlighted and the title shows "(N) New order · Flash Store" until window focus or accept/reject. Socket unchanged.
- **E4 (user app):** `services/api.js` single-flight refresh; logout only when `/auth/refresh` answers 401/403; network error, timeout, 429, 5xx keep the tokens and throw "Couldn't connect…" (`code: 'NETWORK'`). Also fixes FI-192 (an error on the retried call no longer signs the customer out). Driver app: FI-209, not changed.
- **E5 (backend):** the no-driver and store-preparation timeout cancels now push the customer once, after COMMIT, with refund or "not charged" wording. A failing push never affects the cancel or refund.
- **E6 (backend):** a saved-card charge Paystack doesn't answer keeps its reference, answers 202 pending, and sends an admin alert (order number and reference only, not awaited). A definite decline still clears the reference. Trade-off under FI-195.
- **E7 (backend + user app):** cards are saved only when the customer ticks "Save this card for next time" (off by default, new card only): `saveCard: true` → Paystack metadata → webhook saves only on `metadata.saveCard === true`. Older app builds never send it, so no card is saved from them. Production had 0 saved cards (founder).
- **E8 (docs):** FI-202..FI-209 added (section P); FI-192 marked fixed; FI-195 trade-off note.
- **Tests:** backend unit (new: `orderPickupAddress` 9, `preTestflightPayments` 14, `savedCardConsent` 10, `timeoutCancelPush` 10); backend integration (new: `preTestflightFixes` 4, real local Postgres 17 at 127.0.0.1:55432); user app (new: `apiRefresh` 16, `PaymentScreenPaid` 5); portal (new: `OrdersPolling` 11). Counts in the PR.
- **Not verified:** on a phone or in a real browser tab (focus/visibility behaviour, push delivery); a real Paystack timeout.
- **Ships as:** backend and store portal deploy on Render on merge; user app as an EAS update to runtime 1.1.0 (JS only). Driver app: nothing.
- **Note:** open PR #114 also changes `paystackService.js` (different hunks) and will need a rebase after this merges.
- **CodeRabbit (11 findings: 8 inline + 3 in the review body):** fixed 4 (money/login/stability): requests waiting on a refresh now share its outcome (no second refresh that re-sends a rotated token); a saved-card charge with no answer (app 20 s vs Paystack 30 s) no longer shows "Payment Failed" and a 409 pending now starts the confirmation wait; the timeout-cancel pushes are no longer awaited (a hung push stalled the cron); the pushes say "refund initiated" only when Paystack accepted it. The other 7 are FI-211..FI-217; FI-210 (push transport has no timeout) is pre-existing, found through the review.
- **CodeRabbit 2nd review (5 findings):** fixed 1 regression from E2 (after the 90 s window Pay is disabled, so "Still confirming" now offers "Reopen payment page" for the same page; no new payment) and tightened the timeout test (Pay really works again). Recorded FI-218 (High, pre-existing: a refunded duplicate charge can block the order's own refund), FI-219 (High, founder: a kept saved-card reference can be superseded by a new-card payment after 2 minutes; a simple block was tried and reverted because it strands declined/OTP customers), FI-220 (Low).
- **CodeRabbit 3rd review:** "Reopen payment page" now asks the backend first and never reopens a page for an order that was cancelled (told to place a new order) or paid (goes to the order) meanwhile, or when the check fails. Refund-wording follow-up answered (an existing processing refund is a real earlier refund; the duplicate-charge case is FI-218; the preparation socket text is pre-existing).
- **CodeRabbit 4th review:** a saved-card decline that Paystack reports inside a successful reply (`data.status: 'failed'`) used to be answered 202 "awaiting confirmation" with the reference kept; with E2 (Pay disabled in "Still confirming") the customer was stuck until the 30-minute cancel. It is now marked payment_status 'failed' for that attempt only (reference kept, exactly as the charge.failed webhook does) and answered 400 with Paystack's reason, so the customer can retry at once and an app already waiting on confirmation sees "failed" (5th review: clearing the reference left such a waiter stuck). Other non-success statuses unchanged. Tests: unit + a real-database case (decline, status check says failed, immediate retry charges once).
- **Founder answers (2026-12-08, head d2a661a reviewed; CodeRabbit stays paused):** FI-219: saved cards switched off for TestFlight (`SAVE_CARD_ENABLED = false` in PaymentScreen.js: no tickbox, initialize sends `{ orderId }`); backend unchanged; option (a) required before switching back on. FI-212 fixed in the portal (seen order IDs instead of a created_at cut-off). FI-215 accepted for TestFlight, fix before public launch. FI-218 gets its own PR after #120 merges.

## 2026-12-07 — New product card on Home (`launch/home-card`, PR open)
- **Why:** founder card spec. The Home grid showed two small cards per row with a cropped 180 px cover photo, so clothes were cut off and only one photo was ever seen.
- **What changed (user app only, JS only):**
  - New `components/HomeProductCard.js` (memoised): one full-width card per row, radius 20, white. The photo area is 4:3 and white, and each photo is shown whole (`resizeMode="contain"`). The brand pill sits top-left and the existing "Sold out" label (#117, same `sold-out-<id>` testID) top-right; page dots appear only with 2+ photos. Below the photo: the name (bold 20), "CATEGORY • SIZE" (uppercase, letter-spaced, grey), the price (bold 24, "R220", no ".00"), and a round black bag button (`accessibilityLabel` "View <name>"). The card, a photo and the bag button all only open the product screen; nothing on the card adds to the bag. No wishlist heart. A swipe on the photos does not open the product.
  - New `hooks/useAutoCarousel.js`: next photo every 3.5 s, looping. A touch or swipe pauses it, and it resumes 5 s after. It runs only when Home is focused, the card is at least 60% visible (FlatList viewability), the app is in the foreground (AppState), and Reduce Motion is off (unknown counts as on). There is exactly one timer per card, cleared on pause, blur, background and unmount. One photo: no timer, no dots. Only the next photo is prefetched (`Image.prefetch`, errors ignored).
  - New `services/productCard.js`: size label ("ONE SIZE FITS ALL" / "SIZE M" / "S – XL", using `products.isOneSizeLabel`), the detail line, the price text, and the photo list (`images`, else the cover `image`).
  - `screens/HomeScreen.js`: single-column list of `HomeProductCard`, focus tracked inside the existing `useFocusEffect`, and viewability config and handler held in refs. `SkeletonCard` reshaped to the new card (founder-approved: same width, radius, 4:3 photo block, name / category / price blocks, bag circle). Its loading/error/retry logic, `product-skeleton` testID, 6 items and disabled scrolling are unchanged.
  - `components/Skeleton.js`: `useReduceMotion` is now exported (one word, no behaviour change), so the carousel reuses it.
  - Photo loading: every photo page is laid out, but an image is loaded only for photos already shown, the current one and the next one. A photo that fails shows a plain grey placeholder and never affects the others.
- **Not changed:** `ProductScreen.js`, `ProductGallery.js`, cart, checkout, payments, stock logic, product data, the API, the backend, and the store portal. The #116 loading/error/empty states are unchanged apart from the skeleton's shape. No new dependency, no native module, no `app.config.js` change.
- **Tests:** new `__tests__/useAutoCarousel.test.js` (16, fake timers: advances, loops, pause and resume after 5 s, swipe, blur/out of view, background, unmount clears timer and listener, never more than one timer, one photo and no photos mean no timer, Reduce Motion on/unknown means no slide, prefetch only the next, failed prefetch safe). New `__tests__/HomeProductCard.test.js` (17: contain on a 4:3 area, dots only with 2+ photos, size label rules, card and bag button open the product and never call `addToCart`, "Sold out" still shows, no heart, failed photo placeholder, lazy loading, auto-slide and swipe). New `__tests__/productCard.test.js` (12). Existing tests unchanged. Mutation checks: removing the timer cleanup, the Reduce Motion check, the background check, the one-photo rule or the 5 s resume, using `cover`, showing dots for one photo, or a bag button that does nothing each makes at least one test fail.
- **Verified locally:** user app jest 16 suites, 129 tests (13 / 84 before; the 84 pass unchanged); `expo export` (Android) bundles.
- **Not verified:** on a phone (look, swipe feel, auto-slide timing on a real device).
- **Ships as:** an EAS update to user-app runtime 1.1.0 (JS only).
- **Docs:** FI-200 and FI-201 (both Low, Open), recorded in the PR #118 comment, are now in `FOUND_ISSUES.md`. No new FI from this PR.
- **Note:** CLAUDE.md's "Expo SDK 56 / React Native 0.85" is stale. The user app is on Expo 54 / React Native 0.81 (`package.json`). CLAUDE.md is not edited in this PR.

## 2026-12-07 — Unpaid orders give their stock back after 30 minutes (`launch/drop-stock-hold`, PR open, FI-187)
- **Why:** for a limited drop (FLASH CORE, 7 caps), a few abandoned checkouts could show "Sold out" for over an hour while nobody had paid. Founder decision 2026-12-07: 30 minutes, act on Paystack only on a definite answer, refund any late payment automatically, stock back exactly once.
- **Root cause:** `Order.create` takes the stock at checkout, and both unpaid-order checks waited 60 minutes (the never-started one ran every 15 minutes, so 60–75). Found on the way: (1) the never-started cancel did not re-check the order under its lock, so a customer who paid between the scan and the cancel could have a paid order cancelled and restocked with no refund on that path; (2) the reconciliation job finished a found payment differently from the webhook (always to store acceptance, even when the store was closed); (3) when the webhook and the job recorded the same payment at the same moment, the second one sent a false "An order was paid twice" admin alert (reproduced by disabling the fix: the integration test then fails); (4) the order screen told an unpaid customer "If you were charged, your refund will follow the policy…", sent no push, and kept polling a cancelled order every 5 s.
- **Backend:**
  - `utils/constants.js`: `UNPAID_ORDER_HOLD_MINUTES = 30`, used by both checks.
  - `server.js`: `cancel-payment-never-initiated` every 5 minutes (was 15). The payment check was already every 5 minutes. Both are interval crons, so time zones don't apply; Render's overnight sleep still pauses them (FI-090).
  - `orderStateMachineService.cancelAbandonedPaymentPendingOrders`: 30 minutes, and a re-check under `FOR UPDATE` (still `payment_pending`, still no reference, not paid).
  - `orderChargeService.finishCardPayment()`: the webhook's after-payment steps, moved unchanged; `webhookController.handleChargeSuccess` and `paymentReconciliationJob.advancePaidOrder` both call it. `applyOrderCharge` returns `duplicate` when its stray insert hits the same Paystack transaction already recorded by the other path.
  - `paymentReconciliationJob.cancelStalePendingPayments`: 30 minutes. Failed/abandoned/reversed cancel ("reversed" kept, founder); success is left to `reconcilePendingPayments`, which runs first in the same cron and goes through `applyOrderCharge` + `finishCardPayment`. Only unpaid orders are ever looked at (query and lock re-check), so a "reversed" on a paid order can't cancel it.
  - New `services/unpaidOrderCancellation.js`: after either timeout cancel commits, the socket message, a push ("Your order was cancelled because payment wasn't completed. You haven't been charged.") and a refresh of the cached product list. `notificationService.notifyUserOrderUpdate` takes an optional message.
  - `models/Order.js`: order detail and order list return `cancellation_reason` and `late_payment_refunded` (additive; existing indexes).
- **Late payment after a cancel (rule 3):** already covered by `applyOrderCharge` (#102): the payment is recorded as `stray`, refunded in full through `RefundService.refundStrayPayment` (retried by the cron if it fails), with an admin email; the order and its stock are not touched. Now proven on real Postgres.
- **User app (JS only, EAS update to runtime 1.1.0):** `services/orderCancellation.js` + the cancelled banner in `OrderStatusScreen.js`: "This order was cancelled because payment wasn't completed. You haven't been charged.", or, if a payment arrived afterwards, that it is being refunded in full automatically; other cancels keep the old text. The screen stops polling a cancelled order.
- **Tests:** new `tests/integration/unpaidStockHold.test.js` (17, real Postgres: 31 vs 29 minutes for both cases; failed/abandoned/reversed; success through the webhook's steps, store open and closed; pending/ongoing/error/"not found" change nothing; paid orders never touched; cron + webhook + customer cancel racing over 9 rounds with each one leading in turn, all three winners seen; late payment refunded with stock not taken again; webhook + reconciliation seeing the same success over 8 rounds). New `tests/unit/unpaidStockHold.test.js` (15). User app `__tests__/OrderCancelledText.test.js` (9). Two existing assertions changed, only because the founder changed the number: `stuckOrderRecovery` "defaults to 60 minutes" → 30, `refundCapsAndStalePayments` "older than 60 minutes" → 30. No webhook or reconciliation test was changed.
- **Verified locally:** backend `npm test` 95 suites, 1,519 tests (93 / 1,487 before), unit + integration on the local test DB; user app jest 13 suites, 81 tests (12 / 72 before); user app `expo export` (Android) bundles. No schema change, no new dependency; `paystackService.js` and the store portal untouched.
- **Not verified:** on a phone; against real Paystack (never called in tests).
- **Open:** FI-199 (old payment page, lost webhook), FI-198 (07:00 release gap), FI-195 (Paystack "not found" held for ever; founder leaning recorded), FI-196 (50-oldest limit), FI-197 (two pushes per card payment). FI-191 partly done (timeout cancels now refresh the product list).
- **CodeRabbit on #118 (9f16c27), founder-approved fixes:** 7 points (3 inline, 1 in the review body, 3 architecture notes). Fixed:
  - a cancelled order refuses new payments: `paymentController.initializePayment` (checked before `paystackService.initializePayment`, which #114 changes and is untouched) and `chargeSavedCard` (under the row lock) answer 409 `ORDER_CANCELLED` "This order was cancelled. Please place a new order." without calling Paystack;
  - safety net `paymentReconciliationJob.reconcileCancelledOrderPayments` in the 5-minute payment cron: orders cancelled in the last 48 hours with a reference and `payment_status` 'pending'/'failed', newest first, 50 per run, one Paystack call at a time; only a success acts, through `applyOrderCharge` (stray, full refund, admin alert); the order and stock are never changed; a reference already recorded as stray is skipped;
  - `late_payment_refunded` counts `stray_refunded` too, and the app's wording ("A payment for it arrived afterwards, and Flash refunds it to you in full.") is true before and after the refund completes;
  - `finishCardPayment` reads the clock once;
  - the order screen has a Refresh button on a cancelled order.

  Recorded, not changed: FI-198 (07:00 release gap). Not done: combining cache clears per cron run (trivial at this size).
  Tests: 10 more integration tests (refusals with Paystack never called; lost webhook recorded and refunded once, second run does nothing, still shown after the refund completes; webhook + safety net at once over 6 rounds: one refund; 'paid'/'refunded' never picked up; 49 h not checked, 47 h checked; failed/abandoned/error do nothing). Removing the payment_status filter, or widening the 48-hour window, makes these tests fail. 2 more app tests (Refresh).
  Verified locally: backend `npm test` 95 suites, 1,529 tests; user app 13 suites, 83 tests; `expo export` (Android) bundles.
- **CodeRabbit's second review of #118 (71dbf9b), founder-approved fixes:** 6 points (3 inline, 3 architecture notes; one inline was its earlier refresh comment, already fixed). Fixed:
  - the safety net cycles through every candidate: each run resumes after the last order it checked (newest cancellation first, keyset on cancellation time + id, time carried as exact text) and starts again from the newest at the end; the position resets on restart (accepted);
  - the safety net is its own cron job, `cancelled-order-payments`, every 5 minutes, so its Paystack calls never delay `payment-reconciliation`; the cron runner already never lets a job overlap itself;
  - a failed Refresh shows "Couldn’t refresh. Try again." with a retry (APP_STATES Rules 4 and 6); a successful refresh that finds nothing new stays quiet.

  Recorded: FI-199 (old payment page with a lost webhook; open, after #114). Already recorded: FI-198.
  Tests:
  - integration: a full cycle with 2 per run asks about every candidate exactly once, in order, records the oldest one's late payment, then starts again from the newest; if the cursor never advances, the test fails;
  - unit (`cancelledOrderSafetyNetCron.test.js`, 5): its own job every 5 minutes; payment-reconciliation no longer runs it; a slow safety net doesn't hold up payment-reconciliation; a second tick is skipped while it runs; an error is contained;
  - app (2): failed refresh, then retry; a quiet successful refresh.

  One existing assertion changed, because a job was added on purpose: `cronRegistration.test.js` 16 → 17 jobs.
  Verified locally: backend `npm test` 96 suites, 1,535 tests; user app 13 suites, 84 tests; `expo export` (Android) bundles.

---

## 2026-12-06 — Limited drop: product photos, stock shown to customers, race safety (`launch/cap-drop`, PR open)
- **Why:** the founder's first drop, "FLASH CORE" (one black cap, R220, Casual, One Size, 7 units, 3 photos). The founder adds the product himself in the store portal after this is live; no product was created in any database.
- **Root causes:** a product had one `image_url` only; the public API returned the exact `stock_by_size` but no app used it, so a sold-out item looked buyable until checkout, which answered with one generic message; the portal's stock edit wrote the whole map it had loaded, so a sale made meanwhile was undone (FI-188).
- **Schema, v47 (additive; applied by the founder through steps A–E after merge, never by an AI session):** `flash_inventory.image_urls jsonb NOT NULL DEFAULT '[]'` plus `flash_inventory_image_urls_check` (a JSON array of at most 5). BEFORE `3c793d4b…` (v46 AFTER), AFTER `4bcf5794…`; file sha `3f948359…`, rollback sha `8aba65f2…`. Computed per PROD_MIGRATIONS §4 in a `--network none` postgres:17 container: change = 1 statement, re-apply no-op, wrong sha refused, rollback returns to BEFORE. `schema_check.sh` PASS. The backend is safe before v47 (runtime pg_attribute check, cached 60 s; FI-193).
- **Backend:** public products go through `utils/productCatalog.toPublicProduct`: photos in order (`images`, `image_url` = cover), per size `in_stock` plus `left` only when 3 or fewer, `sold_out`; never cost price or the exact map. Portal: `POST/PATCH /api/store-inventory/:id/photos` (add one with the same type/size/ownership checks; reorder/remove by sending the full order; locked read-modify-write). Stock edit: optional `expected_stock_by_size`, compared under `FOR UPDATE`, 409 `STOCK_CHANGED`. `Order.create` (still one locked transaction) now reports every short line with a code (`OUT_OF_STOCK` / `ITEM_UNAVAILABLE`) and items; the order endpoint answers 400 `{error, code, items}` and clears the cached product list on every order and refusal.
- **Store portal:** up to 5 photos per product (cover badge, move left/right, remove, add); 'One Size' in the size list; the stock edit sends the map it loaded and reloads on 409.
- **User app (JS only, EAS update to runtime 1.1.0):** swipeable gallery (FlatList paging, page dots, `contain` on white); one size chosen automatically, "One size · Adjustable" for a one-size label (any other single size reads "Size M"); "Only N left" with the quantity capped; Home "Sold out" label (the product stays visible); disabled "Sold out — wait for the next drop"; a checkout refusal marks each cart line with its reason and offers Remove / "Change to N", and refreshes the list.
- **Race safety, proven on real Postgres (`tests/integration/capDropStock.test.js`):** 7 in stock, 10 concurrent orders of 1 → exactly 7 succeed, 3 get `OUT_OF_STOCK`, stock 0; a cart of 2 with 1 left fails and takes nothing; two racing cancels restock exactly once; the portal stock edit gets 409 after a sale; a deactivated product is never listed and is refused; the database refuses a 6th photo.
- **Unpaid hold (reported, not changed):** 60–75 minutes when payment was never started; indefinitely while Paystack gives no definite answer (FI-187, founder decision).
- **Verified locally:** backend `npm test` 93 suites, 1,487 tests (1,461 before the review rounds) (unit + integration on the local test DB, v47 applied by `npm run test:db:migrate`); user app jest 12 suites, 72 tests; user app `expo export` (Android) bundles; no package, app.config or native changes. Store portal: not run locally (no `node_modules`; installing needs approval), so its counts come from CI.
- **Not verified:** on a phone; v47 on production (the founder's steps A–E).
- **Open:** FI-187, FI-189 to FI-194.
- **CI and CodeRabbit (5244aa2):** the portal job failed: 7 photo tests never rendered the page (test mistake), and one real bug, where reloading after a 409 cleared the "Stock changed, reload" message (`loadProducts` clears the banner when it starts). Both fixed. CodeRabbit had 16 findings (2 major, 11 minor, 2 trivial, 1 nitpick; 9 inline, 7 in the review body only). 15 fixed:
  - the order response no longer waits for Redis, and refusal-triggered cache refreshes are throttled to one per 10 s;
  - a photo upload the locked append refused, or that failed, is deleted (`s3Service.deletePublicFile`);
  - photo reorder/remove sends the list the page loaded (`expected_image_urls`, 409 if it changed);
  - stock counts stored as strings stay editable and are written as integers, and `addProduct` validates the stock map;
  - the portal has "Replace" for the cover (works before v47);
  - a removed or cleared cart line drops its mark;
  - after the first short line, checkout reads later lines without locking or decrementing them;
  - the catalog falls back if v47 is rolled back while "applied" is cached;
  - a test covers two short lines.

  1 deferred: the token-refresh retry (FI-192; changing it needs founder approval).
- **CodeRabbit second review (e8f1132), 7 findings (5 minor, 2 trivial; 5 inline, 2 in the body only). 6 fixed:**
  - an upload is deleted only after a definite refusal, never after an unknown outcome (a COMMIT whose acknowledgment was lost) (2 findings);
  - a failing basket counts the lines it doesn't take, so a later line for the same product and size is reported correctly;
  - "Replace" sends the cover the owner saw (`expected_cover`, 409 if another tab changed it);
  - a cover upload falls back to the one-photo write if v47 was rolled back while "applied" was cached;
  - the throttle test uses its own clock.

  **1 declined:** a failing basket keeps the locks it already took while it reads the remaining lines. Those reads are single-row primary-key lookups in the same short transaction, and the brief requires naming every refused line.
- **CodeRabbit third review (b9246e7), 5 findings (4 minor, 1 trivial; 2 inline, 3 in the body only). 4 fixed:**
  - the expected cover is enforced when another tab emptied the gallery;
  - before v47, the cover is checked in the same atomic UPDATE (409 on a mismatch);
  - a first photo sends `expected_empty`, so it can't replace a photo another tab just added;
  - an append whose locked read fails because v47 was rolled back deletes its upload and answers `PHOTOS_NOT_READY`.

  **1 answered, not changed:** whether gallery writes should wait for step E. Rule 5 only requires the code to be safe before and after the SQL. Steps D and E run back to back, and the store-write switch can stop writes. If E fails, the founder rolls back, and any extra photos added in between are lost (covers are kept).
- **CodeRabbit fourth review (6da86a1), 3 findings (2 minor, 1 trivial). All fixed:**
  - before v47, an empty-string cover counts as "no photo";
  - `addProduct` inserts without `image_urls` if v47 was rolled back while "applied" was cached;
  - the cover write checks the schema fresh (`fresh: true`), so a stale "not applied" can't half-write a v47 gallery.
- **CodeRabbit fifth review (84dd83b), 2 findings. Both fixed:**
  - the fresh schema check now runs before the upload, so a failed check leaves no stray file;
  - the rollback note now says to wait a minute, because Redis can serve the extra photos until its 60 s expiry and a restart doesn't clear it.

## 2026-12-06 — Loading states and skeletons (`launch/ui-skeletons`, PR open)
- **Why:** the founder's recording showed Home's category chips stretching into tall bars when a search had no results (FI-181), and the user app showed demo products that could not be ordered while loading, after a failed request, or for an empty store (FI-182).
- **Root causes:** every React Native ScrollView has `flexGrow: 1`, so with an empty list the chip rows took part of the free space; `FlashContext` started with `FALLBACK_PRODUCTS` and swallowed load errors.
- **User app (JS only, EAS update to runtime 1.1.0):**
  - `components/Skeleton.js` (new): pulsing placeholder (Animated opacity, native driver); static grey when Reduce Motion is on or not yet known; hidden from screen readers.
  - `services/products.js` (new): fetch + normalise products; rejects on failure. `FlashContext`: demo list removed; `productsStatus` + `reloadProducts({ quiet })`, newest request wins; `fetchOrders()` now resolves true/false (callers that ignore it are unchanged).
  - Home: chip-row fix (store row too), skeleton grid, "Couldn’t load products" + Try again, empty-store message, pull to refresh. Product: image skeleton. Orders: skeleton cards and an error state (FI-183). Order status: status-card skeleton. Tracking: driver-card skeleton while the order loads.
- **Driver app (JS only, EAS update to runtime 1.0.1):** `components/Skeleton.js` (new, dark copy). Dashboard: a placeholder screen in the dashboard's layout (greeting, toggle card, stats, available orders) instead of the full-screen spinner; as before, nothing is tappable until the first load settles. Earnings: skeleton cards and rows, and an error state (FI-183). Payout Account (`bank.js`) left for after #114 (FI-185).
- **Verified locally:** user app jest 8 suites, 36 tests pass (6 new files + 1 new OrderStatus test); mutation checks: without the chip-row fix or the Orders error state, 3 tests fail. Driver lint: 1 error and 4 warnings, the same as main. `expo export` iOS and Android: both apps bundle. No app.config, package, eas.json or native changes.
- **Not verified:** on a phone. The driver app has no test runner (FI-186).
- **CodeRabbit review (aaaef1e), 4 minor findings, all fixed:** the first version made the dashboard usable during its first load, so a late startup response could restore an accepted trust request, revert an order status the driver had just advanced, or repopulate the active order after sign-out. The loading gate is back (placeholders, nothing tappable). The Skeleton now ignores a late first Reduce Motion answer once a change event has arrived (both apps; new test, mutation-checked).

## 2026-12-05 — Customer email links that work on iPhone (`launch/email-link-pages`, PR open)
- **Why (verified from Render logs, 5 Dec 16:36 UTC, TestFlight user app 1.1.0 build 3):** the verification and reset emails' buttons were `flash://` links (no scheme in the user app; Gmail drops them), and the https copy links returned 404 `Cannot GET /verify-email`. Email sign-ups couldn't verify, so they couldn't sign in, and nobody could reset a password (FI-175). The same log line showed the token in the URL (FI-176).
- **Backend:**
  - `routes/emailLinkPages.js` (new): `GET /verify-email?token=` shows a "Confirm my email" button; its form POST verifies. `GET /reset-password?token=` shows new password + confirm (min 10 characters, same as the API); its POST resets and signs out other devices. Nothing is spent on GET, so email link scanners can't use a token up. Separate pages for expired, used and unknown links, each saying how to get a new email from the app. Plain HTML forms, inline CSS, no JavaScript, no external resources; `Cache-Control: no-store`, noindex, `Referrer-Policy: no-referrer`. The token is echoed only in a hidden field, and only after the database confirms it's live. No page names an email address.
  - `services/emailTokenService.js` (new): the token lookup and spend, shared by the pages and the existing `POST /api/auth/user/verify-email` and `/reset-password`, whose responses are unchanged. Spending is one conditional `UPDATE … WHERE used_at IS NULL … RETURNING` in the same transaction as the change.
  - Rate limit: the page POSTs use the existing `authLimiter` instance (10 per 15 minutes per IP, the same counter as `/api/auth`). Only its 429 body is shown as a page instead of JSON. The GETs use the general API limiter (100 per 15 minutes per IP), added after CodeRabbit's review.
  - `utils/redactUrl.js` (new) + `server.js` pino `serializers.req` + `errorHandler.js`: any `*token*` query value is replaced in request logs, error logs, Sentry `extra.url` and the 404 body.
  - `emailService.js`: the button and copy link both use `APP_URL/verify-email?token=…` / `APP_URL/reset-password?token=…`; the `flash://` links are gone. The text part of the reset email keeps the paste code as a fallback.
- **User app (JS only, EAS update to runtime 1.1.0):** ForgotPassword's sent screen says "Check your email and tap the link to set a new password, then come back and sign in." Its main button returns to sign-in; "Have a reset code instead? Enter it here" opens the paste screen (wording now "code", not "token"). Login has a static "Forgot your email? Try Sign in with Apple, or email support@flashdelivery.co.za"; nothing is looked up.
- **Drivers:** the driver app has no "Forgot password?" and no email verification, and the reset flow covers `users` only. Recorded as FI-177; not built here. Store-portal reset untouched.
- **Verified locally:**
  - `tests/unit/emailLinkPages.test.js` (new, 32 tests at first, 36 after the review, real Express app via supertest, in-memory `email_tokens`): GET valid / expired / used / unknown / missing / repeated / oversized / wrong-type token; GET spends nothing; POST success, second use, expired, unknown; password too short, mismatch, missing, repeated field; dead link reported before password problems; DB error rolls back and shows a plain page; 429 page after 10 POSTs and the counter is shared with `/api/auth`; no token or password in any pino line; the JSON API's old answers; both emails have the https link twice and no `flash://`.
  - Mutation check: with the request serializer removed, the two log tests fail.
  - Backend unit suite: 78 suites, 1,321 tests pass. User app jest: 2 suites, 8 tests pass (new `PasswordHelpCopy.test.js`). User app `expo export --platform ios`: clean.
- **Not verified:** a real iPhone and Gmail (device test script in the PR). Integration tests run in CI on Postgres.
- **CodeRabbit review (all five fixed, one commit):**
  - nested query keys (`?a[token]=…`) are redacted in the logged query object as well as the URL;
  - the rollback test now uses a fake that snapshots on BEGIN and restores on ROLLBACK. A failure on the last statement, after the token is spent and the password written, leaves the token unused and the password unchanged, and the same link then works; the same is checked for email confirmation;
  - page GETs use the general API limiter (100 per 15 minutes per IP, the `/api/` counter) and refuse with a page, without a database lookup;
  - **rollback warning** (also in FI-175 and the PR): emails already sent point at these pages, so rolling the backend back makes every outstanding link 404 again. Keep the pages when rolling anything else back;
  - the error page no longer promises the link is unused: it says to open the link again in a few minutes, and that "already used" then means the change may have gone through.
  - Tests: 36 in the file. Mutation checks: with the service's ROLLBACK removed, the two rollback tests fail; with the nested redaction removed, two redaction tests fail.
- **Render platform logs:** the founder accepted the risk (FI-178): tokens are single-use, and links expire after 24 hours (verify) or 1 hour (reset).
- **CodeRabbit's second review (a396cba):** it confirmed the five fixes and raised two new minor points. Both are recorded as Open, Low, with no code change (founder, 2026-12-05): FI-179, the pages share the app's per-IP rate-limit counters (CGNAT note; revisit if users report 429s); FI-180, during a deploy's version overlap one reset link could succeed twice (a race that existed before #115; revisit only if seen).

## 2026-12-05 — Driver app launch crash: missing URL scheme (#113, `launch/driver-url-scheme`)
- **Why (verified from a live iPhone console log of TestFlight build 5):** `RCTFatalException: Unhandled JS Exception: Error: Cannot make a deep link into a standalone app with no custom scheme defined` at `ContextNavigator` → `ExpoRoot`. The driver app's `app.config.js` had no `scheme`. Expo Router needs one in standalone builds; in development Expo supplied its own, so it never showed (FI-165).
- **Change:** `scheme: 'flashdriver'` at the top level of `flash-driver-app/app.config.js`, with a comment. Nothing else in app code; no dependency or version change; `flash-user-app` untouched (React Navigation, no deep-link code). Cut from `main` at `2028cba`; the temporary startup popup (#112, open) is **not** included.
- **Verified:**
  - `npx expo config --type public`: `scheme: "flashdriver"`.
  - **The throwing condition:** expo-linking 8.0.12 `Schemes.js` `resolveScheme()` throws that message when `collectManifestSchemes()` is empty. That function reads `Constants.expoConfig.scheme` (top-level) and then `ios.scheme`, and the bundle id isn't counted, so a top-level `scheme` satisfies it. expo-router 6.0.24 reaches it at launch through `link/linking.js` `getRootURL()` → `Linking.createURL('/')`.
  - **No scheme clash** (`expo config --type introspect`):
    - the iOS URL types become `flashdriver` + `co.za.flash.driverapp`, plus `exp+flash-driver-app` (Expo's dev-client scheme);
    - Android gets `flashdriver` + `exp+flash-driver-app` (plus the existing `https` / `geo` intents);
    - the Google sign-in plugin is used without options (its Firebase path, no `GoogleService` file), so it adds no URL scheme, and its schemes would start with `com.googleusercontent.apps.` anyway;
    - Apple sign-in adds only an entitlement;
    - the user app defines no scheme;
    - nothing in the driver app or backend builds custom-scheme links.
  - `expo lint`: unchanged, only FI-164's error and the 4 old warnings.
- **Version 1.0.0 → 1.0.1 (CodeRabbit's suggestion, applied):**
  - `runtimeVersion` follows `appVersion`, and the scheme is a native change (the runbook, IOS_RELEASE.md §6, requires a bump for those).
  - The founder had published #112's diagnostic update to `production` for runtime 1.0.0 (update group `4c7ab1d8-0d9d-405e-bece-b4405019aa21`). It was bundled without `scheme`, so a 1.0.0 build 6 would have downloaded it and likely failed the same way. Build 6 is 1.0.1, so it never loads that update.
  - Never publish a driver update for 1.0.0 again.
- **Not verified:** that build 6 launches. A scheme is registered in the native app, so this needs a new EAS iOS build; **the real proof is TestFlight build 6 opening past the launch screen.**
- **Also seen in the same log, not fixed:** iOS warns `didReceiveRemoteNotification` is implemented but `remote-notification` is missing from `UIBackgroundModes`, so silent / background pushes won't wake the app (FI-166, not a launch blocker).

## 2026-12-04 — iOS build fix and Apple details (#111, `launch/fi-137-ios-pods`)
- **Why:** the first iOS EAS build of the driver app (`692b973b…`, commit `1dbe0c6`) failed in "Install pods": `The Swift pod AppCheckCore depends upon GoogleUtilities and RecaptchaInterop, which do not define modules`. `@react-native-google-signin/google-signin` 16.1.2 pulls `GoogleSignIn ~> 9.0` → `AppCheckCore`; the user app has the same dependency.
- **Change:** both apps' `expo-build-properties` → `ios.extraPods`: `GoogleUtilities` and `RecaptchaInterop` with `modular_headers: true` (Android settings unchanged; not `useFrameworks`, which `react-native-maps`' Google provider and other pods don't support). Both `eas.json`: `submit.production.ios` gets the founder's Apple ID email and Team ID (`KVLHSK3H4W`); no `ascAppId`. No new dependencies, no version changes.
- **Verified:**
  - `expo config --type prebuild` shows the `extraPods` in both apps;
  - `expo prebuild --platform ios` refuses to generate iOS files on Windows, so it was run in a throwaway Linux container (`node:20`): `ios/Podfile.properties.json` has `apple.extraPods` with both pods and `modular_headers: true` in both apps; Expo autolinking (`use_expo_modules!`) reads that key and adds each pod with `:modular_headers`; no `use_frameworks!`;
  - user app jest 5/5; driver app `expo lint` fails on one pre-existing error (FI-164), `app.config.js` lints clean.
- **Not verified:** CocoaPods can't run on Windows; the next EAS iOS build is the real proof.
- **Founder to do:** delete the generated `flash-driver-app/ios/` and `flash-user-app/ios/` folders (gitignored; the permission system blocked me from deleting them).

## 2026-12-04 — FI-024, FI-020, FI-025, FI-029 and the R20 wallet mismatch (#110, `launch/fi-024-020-025-029`)
- **From `main` at `6bed149`** (v46 applied and verified on production). No migration.
- **FI-024 (#53):** `OrderStatusScreen` no longer crashes when opened with only `{ orderId }` and the fetch fails (the one pre-guard read is null-safe); it shows "We couldn’t load your order" with **Try again**. First render tests in the customer app (`flash-user-app/__tests__/`, jest-expo + Testing Library, founder-approved, local only); the test fails on the old code with the exact crash.
- **FI-020 (#49):** `PUT /api/orders/:orderId/status` refuses `cancelled` (409 `USE_DRIVER_CANCEL`) and points to `POST /api/drivers/orders/:orderId/cancel`, now covered by its own test (one transaction: count, payout reversal, R20 penalty, re-queue). The driver app never sends `cancelled` there.
- **FI-025 (#54), founder decision:** onboarding drivers (`pending_documents`, `documents_submitted`, `under_review`) sign in on all three paths with `status` and `nextStep`; rejected / suspended still refused. `requireApprovedDriver` now also gates earnings, wallet, active order, the generic status endpoint, cash actions, the delivery-count increment and trusted-driver requests (a test reads the real routers). Driver app: approved → dashboard, otherwise → onboarding (with **Sign out**).
- **FI-029 (#58):** the `admin` socket room has no listener; email is the alert channel. New emails: refund failed on Paystack (webhook and poll, no duplicate on the 3rd failure), driver connection lost, new driver application ready. New `sendAdminAlertEmail` (every value escaped).
- **Wallet mismatch (2026-11-29, R20):** cash commission collected from the wallet (`recordCashCommission`) changed `wallet_balance` with no ledger row. Now ledgered as `commission_debit` and subtracted by the daily check (FI-156). No data changed: the historic R20 keeps showing until the founder decides on a correction. Read-only confirmation query in the #110 report; it was checked on a rolled-back reproduction in the local test database.
- **CodeRabbit on #110 (7 findings, each checked):** the refund-failed email names the exact attempt (refund id from `finalizeRefund`), counts extra-payment failures per payment (no duplicate on the 3rd), and says "not retried automatically" for admin refunds; sign-out always clears the session; bank detail routes approved-only. Not changed: alerts lost to a mail outage aren't re-sent (FI-162).
- **CodeRabbit's second pass (4 findings):** the email's "retried automatically" now comes from the retry jobs' own SQL (shared constants in `paymentReconciliationJob`, used by both the jobs and `willRetryRefundAutomatically`), so a partial admin refund on a cancelled order is correctly "retried", and an order with another refund in flight or at the limit correctly "not". Proven on real Postgres, including that both jobs still pick up exactly the right rows.
- **Rollback notes (if #110 is ever reverted):**
  - **never roll back the new route guards** (`requireApprovedDriver` on the routes added here). Sessions issued to onboarding drivers stay valid after any revert (refresh doesn't recheck status), and even the old code gives brand-new drivers tokens at registration and first Google / Apple sign-in, so there is no safe moment to remove the guards. Revert other parts if needed, keeping the guards;
  - keep the compatible wallet reader (the `commission_debit` term in the daily check) in any rollback build: the old check doesn't know `commission_debit`, so wallets with new commission rows would be reported as mismatched (balances are unaffected). Never delete ledger rows to quiet the log.
- **CodeRabbit's third pass (5 findings):** the retry check also applies the job's zero-share split rule (shared `cancelledOrderRetryPlan`); the refund-failed and connection-lost emails are no longer awaited (Paystack's 200 and the next order's flag never wait for mail). Rollback and mail-outage points answered (above, FI-162).
- **CodeRabbit's fourth pass:** the refund-failed email checks for another attempt already processing or completed ("do not refund again") and every instruction is advisory. It also flagged FI-163 in existing payment code (a delayed webhook matching a newer attempt); **fixed with the founder's approval**: exact refund-id match first, the transaction-id fallback only for attempts with no saved refund id. Real-Postgres test fails on the old code, passes now.
- **Recorded:** FI-156 to FI-163.

## 2026-11-28 — PR G2: returns per the Terms, Part B (#108, `launch/g2-returns`)
- **Migration v46** (`v46_returns_policy.sql`, rollback, SHA256SUMS, baseline `aefbc6af` → `3c793d4b`, `v46_rehearsal.sh`): `return_requests` gets `return_type`, `resolution`, `photo_keys`, `conditions_confirmed`, `inspection_notes`, `inspected_at`, `inspected_by` and `return_requests_policy_check`. No new table (rule 9: RLS already on). **Not applied**; the founder runs A–E after the second review.
- **Deploy order:** `services/returnsSchema.js` checks for the seven columns (cached 60 s, fails safe). Before v46: the old flow, unchanged; a new-style request gets 503 `RETURNS_UPGRADING`. After: the Part B flow; a request without a type gets 400 `RETURN_TYPE_REQUIRED`.
- **Rules** (`services/returnPolicy.js`): windows computed in Postgres (7 days, 6 months, 48 hours); collection fee = `Order.calculateDeliveryFee` for the order's trip; B3 exclusions for change of mind only; refunds per B4 (change of mind: items less the fee; wrong / damaged / faulty refund: items plus the delivery fee).
- **Customer:** `GET /api/returns/:orderId/options` (the quote shown before confirming); `POST /api/orders/:orderId/return` accepts multipart with up to 5 photos (real JPG / PNG bytes, uploaded only after the order is checked as theirs, deleted again if the request fails).
- **Admin:** *Approve collection* (was Approve), then *Decide after inspection* (approve / reject with notes) → `Return.decideAfterInspection`, claimed under a row lock, refund through `RefundService.adminRefund`, audited in `admin_actions`; evidence on the return's page.
- **App:** `ReturnRequestScreen` rewritten (reason, items, remedy, photos, B2 tick, fee and refund before confirming); `expo-image-picker` ~17.0.11 (founder-approved; same as the driver app; no microphone; camera / photo texts about returns); the order screen offers returns from delivery for 6 months.
- **Tests:** unit `returnsTermsPartB.test.js` (54) and `adminReturnActions.test.js` (8); integration `returnsPolicy.test.js` (15) on real Postgres: rollback → old flow and 503 → re-apply → Part B flow, refunds, replacement, rejection, the CHECK, and an old return finalized the old way. App preview vs server formula: 320 cases, 0 mismatches. Both apps bundle.
- **Review of #109 (CodeRabbit, each checked against the code):**
  - the CHECK could evaluate to NULL (and so pass) for a repair on an untyped row: now `return_type IS NOT DISTINCT FROM 'faulty'`, and a resolution needs a type. v46 re-fingerprinted (AFTER `3c793d4b`, file `da804b1a`), re-rehearsed;
  - a failed v46 check no longer falls back to writing an old-flow return: 503 `RETURNS_UNAVAILABLE`;
  - whole-number quantities only (`1.5` was read as 1);
  - multipart text fields and parts are bounded;
  - a photo that can't be deleted after a failed request is logged;
  - the customer is told when Paystack accepted a refund that couldn't be saved; pushes never hold up the admin's answer;
  - a return stuck in `refunding` is settled from its own refund by opening *Decide after inspection* again (never a second refund);
  - `stripSensitive` on the return actions and G1's refund action, as the panel's rule says;
  - web uploads send the real `File`.
  - **Not changed, recorded:** FI-153 to FI-155; v45's rehearsal derives its fixture from the current baseline, so it only runs at its own commit, like v44's (documented).
- **Founder's second review of #109 (2026-11-29):**
  - **Reject (CodeRabbit, outside the diff):** a Part B return can be rejected with Reject only while `requested`, with a reason the customer is told; once `approved` it is refused (409) and must go through *Decide after inspection*. Pre-v46 returns unchanged. The admin panel's Reject now takes a typed reason (`adminComponents/RejectReturn.jsx`) and is hidden for collected Part B returns.
  - **FI-155 (founder):** no outer time limit for wrong / damaged; flagged after 48 hours; faulty keeps 6 months.
  - **FI-154 (founder):** user app `version` 1.1.0. **No OTA (EAS) update of this code may go to 1.0.0 builds**: they don't have `expo-image-picker`; the 1.1.0 runtime version keeps them apart.
  - **Recovery race (CodeRabbit):** recovery takes the order row lock with `NOWAIT`, so a refund still being written is never read as "no refund"; the final "refunded" write never overwrites a decision saved meanwhile (logged as CRITICAL instead).
  - FOUND_ISSUES: the FI-092..FI-114 table gets its Area column; FI-102 wording.
  - **v46 unchanged** (file `da804b1a…`, baseline `3c793d4b…`).
- **Limits recorded:** FI-148 to FI-153 (FI-153 stays open for a later PR).

## 2026-11-28 — PR G1: money correctness, matching the Terms (#106, `launch/g1-money-correctness`)
- **Plan:** `docs/TERMS_ALIGNMENT_PLAN.md` (G1–G4, F; which need a migration, always through PROD_MIGRATIONS).
- **Cancellation (Terms A9):** new `services/cancellationPolicy.js`.
  - **Full refund** before the store accepts and while it prepares.
  - **Once ready:** the delivery fee plus the items less 10% (store), and 5% (driver) once a driver is assigned.
  - **After collection:** none.
  - The 0%/8% "driver at the store" tier is removed. `created` and `scheduled_for_morning` now refund in full; they refunded nothing before (FI-139).
  - The founder chose (27 Nov) that the charge starts at "ready" and the driver share only applies with a driver.
- **App:** the cancel screen draws every label from the server's preview (FI-140).
- **Flash-side cancellations:** tests confirm each refunds in full (FI-141).
- **Admin refund (H7, FI-100):**
  - `RefundService.adminRefund` and `adminRefundAction.js`, with the form `adminComponents/RefundOrder.jsx`;
  - full or partial, with a typed reason;
  - never more than what's left, no second refund while one is in flight;
  - audited in `admin_actions`; a partial refund leaves the order `paid`.
- **Tests:** new unit tests for every cancellation stage and the admin refund, and `tests/integration/adminRefund.test.js` on real Postgres. Two old tests updated to the new rules.
- **Review fixes (CodeRabbit on #107, each checked against the code):**
  - the timers lock and re-check the order (FI-142);
  - a charge that changed since the preview is refused (FI-143);
  - an accepted refund is never marked failed, and `refund_pending` never overwrites `refunded` (FI-144);
  - an amount that rounds to 0 cents is refused;
  - the plan's G2 timing is corrected.
  - **Not fixed:** a replay after completion (FI-145, needs an idempotency key).
- **Second review pass on #107:**
  - an accepted-but-unsaved refund is marked and adopted by the orphan sweep, never failed;
  - `refund_pending` only while the attempt is processing;
  - the final provider answer is kept;
  - just-cancelled orders wait for their own refund before an admin refund;
  - server-owned reason prefixes can't be typed by a customer (FI-146).

## 2026-11-27 — PR E: iOS release config for TestFlight (#104, `launch/ios-release-config`)
- **Why:** the App Store's Expo Go is SDK 58; the SDK 54 apps go to TestFlight instead.
- **`eas.json` (both apps):** channels `production` and `preview`; `https://api.flashdelivery.co.za` in every profile; `pk_test` removed (FI-120); `submit.production.ios` values are `TODO_FOUNDER_…`, with no `ascAppId` (FI-137).
- **`app.config.js`:**
  - **iOS icons:** the founder's 1024×1024 opaque PNGs;
  - **`ios.privacyManifests`:** the union of the libraries' own `PrivacyInfo.xcprivacy` reasons (scanned in `node_modules`);
  - **user app:** while-using location only (FI-133);
  - **driver app:** honest background-location text (FI-134); the `jsc` workaround removed (FI-135).
- **Code:**
  - Google sign-in not loaded on iOS, in both apps (FI-131);
  - Flash Premium hidden on iOS (FI-132);
  - the tracking map uses Apple Maps on iOS (FI-136);
  - `bank.js` now says "Your earnings will be paid to this account automatically."
- **Checked:**
  - `expo config --type introspect` for both apps (the final Info.plist and privacy manifest);
  - both apps bundle for iOS;
  - lint of the changed driver files.
- **Docs:** new `docs/IOS_RELEASE.md`; L-16 moved to the day the TestFlight builds install; TESTING.md points there.

## 2026-11-27 — Step 1: Sunday's real-money fixes (#102, `launch/step1-sunday-fixes`)
- **Audit first:** `AUDIT_REPORT.md` + `audit/` (verdict NOT READY; kept uncommitted until the founder confirms the repo is private).
- **Driver plans free** (FI-127): the plan check is gone from go-online and available orders; the driver app shows no plans.
- **Plan purchase switched off** (founder, 27 Nov): `POST /api/subscriptions/driver/purchase` answers 410 to every request and takes no payment.
- **Founder's production check (27 Nov, read-only):** the only rule on `payments`/`payment_refunds` is UNIQUE (`provider_transaction_id`); 0 saved cards, 0 pending orders with a reference, 0 cancelled-but-paid orders, 0 refunds. So no test-mode leftovers, and the new `stray` statuses meet no constraint.
- **Every charge recorded or refunded** (FI-122): new `services/orderChargeService.js`, shared by the webhook and the reconciliation job. Paying an older Paystack page now pays the order; a late, duplicate, wrong-amount or wrong-reference charge is recorded as `stray`, refunded in full, and emailed to admins.
- **Retry caps** (FI-123, FI-124): unpaid card orders are cancelled after 60 min only on a definite Paystack answer, and restocked once (charge.failed no longer restocks). Refunds: 3 automatic attempts, then an admin email and a manual **Retry refund** in the admin panel.
- **Delivery code** (FI-125): stripped from every JSON response.
- **Account takeover** (FI-013): link only when both emails are verified; drivers never linked by email; Apple's body email ignored.
- **Cash** (L-16): a test proves a cash order is refused server-side with `cash_orders` off, with no database write.
- **Webhook fail-closed** (FI-121) and the **return page** `/payment/return` (FI-119).
- **Found while testing on real Postgres** (FI-126): `finalizeRefund` had never worked (two SQL errors), so no order was ever marked refunded. Fixed.
- **Tests:** new unit tests for each item, plus `tests/integration/paymentRecording.test.js` on the local test database. Paystack was never called.
- **Not done:** email verification (FI-015), waiting for the founder's test; everything in PROJECT_STATE's "Later steps".

## 2026-11-26 — PR D: the user app shows card, hides cash, handles the return from Paystack (#100, `launch/user-app-card-payments`)
- **`screens/PaymentScreen.js`:**
  - **card only**. Cash is hidden, because today it collects the whole total, items included (FI-092); the `cash_orders` switch refuses it server-side too.
  - **The immediate `verify` after `Linking.openURL` is gone.** It ran when Safari opened, before the customer had paid.
  - The payment page URL is kept, so **"Reopen payment page"** works. Within 2 minutes the backend returns the same reference without a URL, so it never starts a second charge.
  - **Saved cards** wait for the same confirmation.
- **`hooks/usePaymentConfirmation.js` (new):** it waits for the customer to return (AppState → active), then polls `GET /payments/status/:orderId` every 4 s for up to 90 s, only while the app is in front. The outcomes are paid → the order screen (with the chosen driver assigned once); failed or cancelled → a message and "Try again"; still pending → "Still confirming…, you won't be charged twice", plus "Check again" and "View my order". The webhook stays the source of truth.
- **OTA vs build:**
  - **No new dependency or native module** (`package.json` untouched); `expo export --platform ios` bundles cleanly.
  - Expo's build records show **no iOS build of the user app exists**, and the Android builds have no update channel. So iPhone testers use **Expo Go with a published update**, and PR D ships by publishing one (no build).
  - **Risks:** whether the store's Expo Go still opens SDK 54 is unverified (FI-117); publishing must set `EXPO_PUBLIC_API_BASE_URL` (FI-118); the Paystack callback page is unverified (FI-119).
- **Not verified on a device.** The user app has no test runner, and adding one would be a new dependency. The founder checks on his iPhone after publishing (TESTING.md).
- **Docs:** FOUND_ISSUES FI-096 updated, FI-117–FI-120 added; TESTING.md has the publish runbook; checklist L-16.

## 2026-11-26 — PR B: L0.5b kill switches (#98, `launch/l05b-kill-switches`)
- **As approved (plan 2026-11-21):**
  - **`services/featureSwitches.js`:** `isEnabled(key)` with a 15 s cache. It keeps the last known value if a read fails (and retries 15 s later). On a cold start, `driver_payouts`, `premium` and `boosts` fail closed and the rest fail open. An env `FEATURE_<KEY>=off` always wins.
  - **`setSwitch`** updates the row and writes `admin_actions` (`feature_switch_changed`: key, old value, new value, reason, admin) in one transaction, plus a log line without the free-text reason.
- **Guards (`middleware/requireFeature.js`):** refusals are 503, `Retry-After: 300`, `{error, code: "FEATURE_OFF", feature}`, with the approved messages, on:
  - `card_payments`: initialize, charge-saved-card;
  - `new_orders`: `POST /orders`;
  - `cash_orders`: cash-on-delivery;
  - `store_portal_writes`: all store inventory, staff and banking writes, but **not** store order handling;
  - `signups`: user and driver register, store onboarding apply, **and new accounts through Google/Apple sign-in** (existing accounts still sign in);
  - `premium`: the two purchase routes;
  - `boosts`: purchase, promotions;
  - `driver_payouts`: guards **`PayoutService.processRequestedPayout` itself**, so the L3 nightly job and any future caller are stopped before any database write or Paystack call.
- **Never blocked:** webhooks, verification, reconciliation, refunds, cash OTP, cancellations, store order handling, driver status updates, login and refresh.
- **Admin panel:** a `feature_switches` resource (list and show only; no generic edit, new or delete) with **"Switch off" / "Switch on"**. They use a custom page with a **required typed reason** (`adminComponents/FeatureSwitchToggle.jsx`), and the handler refuses an empty reason too. The list's "Effective now" shows an env override. `adminCoverage`: `feature_switches` moved to covered.
- **`GET /api/status/features`:** public, `Cache-Control: public, max-age=15`, `{features: {key: {enabled, message}}}` and nothing else.
- **Tests:**
  - `featureSwitchGuards.test.js` runs on the real `createApp`. Every guarded route gives the approved 503 with every switch off; every never-blocked route is not refused; nothing is refused with every switch on; and it checks the status endpoint. **Before the routes were wired: 22 of 57 failed**, and all the never-blocked cases passed.
  - `featureSwitches.test.js` covers the cache, last-known values, cold start, the env override, exact messages, the audit transaction, rollback, the reason rules, the guard, the payout guard, and OAuth new and existing accounts. **The 5 payout and OAuth guards failed before they were wired.**
  - `adminFeatureSwitches.test.js` covers the admin actions.
- **End to end on the local test DB, through AdminJS's real actions:**
  - a missing reason is refused;
  - Switch off `cash_orders` → row off, `updated_by` set, the audit row correct, the guard sees off at once;
  - the list shows "Effective now";
  - switch back on;
  - **AdminJS bundles the new component.**
- **Verified:** unit 936/936 (58 suites), integration 28/28 (5 suites). No migration, no new dependency.
- **Docs:** new `docs/KILL_SWITCHES.md` (runbook); FOUND_ISSUES FI-095 fixed; SECRETS_INVENTORY (the optional `FEATURE_*` overrides); checklist L-16 (how to switch cash off for Sunday).

## 2026-11-26 — Admin panel: saving Flash Closet and products with sizes failed (#96, `fix/admin-panel-jsonb-edits`)
- **Founder-reported:** saving an edit to the Flash Closet store shows an error.
- **Found read-only, then reproduced locally** through AdminJS's real edit and new actions against the local test DB:
  - Postgres refuses `SET "service_area_bounds"."maxLat" = ...` ("its type jsonb is not a composite type").
  - **The cause:** AdminJS posts a jsonb ("key-value") field flattened, `prepareParams` keeps the dotted keys beside the rebuilt value, and `@adminjs/sql` hands them all to knex.
  - Only Flash Closet has bounds set, so only its edit failed. **Editing and adding any product with sizes failed the same way** (`"sizes"."0"`).
- **Second finding (FI-116):** the edit form re-posts the fields it hides, so a form left open could silently undo a suspension, an approval or a product deactivation done meanwhile.
- **Fix (`adminPanel.js` before-hooks only; no migration, no dependency):**
  - `prepareJsonbFields`: stores edit, and flash_inventory edit and new;
  - `dropFieldsHiddenFromEdit`: stores, drivers and flash_inventory edit.
  - The jsonb values are validated, and bad input is a field error on the form.
- **Tests:**
  - `tests/unit/adminJsonbFields.test.js` uses the exact payloads AdminJS posted and compiles the SQL with knex (the builder `@adminjs/sql` uses; its own dependency). It failed 18 of 19 before the fix (the 1 that passed is the control showing the old payload's bad SQL), and checks the hook order on each resource.
  - **End to end:** the same AdminJS reproduction now saves the Flash Closet edit, the product edit and the product create, with the stored jsonb correct.
- FOUND_ISSUES FI-115 and FI-116.

## 2026-11-24 — PR A: real-money blockers (#94, `launch/real-money-blockers`)
- **Founder decisions (2026-11-24, after the read-only real-money audit):**
  - **Partner stores will be paid by Paystack split payments** (design A), because Flash must never hold store money. **Store payments stay off until Paystack confirms how refunds on split transactions work** (the founder is asking). Checklist L-17, FI-093.
  - **Sunday 2026-11-29's real-money test is Flash Closet only, card only, cash off.** Checklist L-16.
  - **The returns policy and terms are being drafted separately.** Don't change return windows or fees yet. Checklist L-18, FI-102.
- **C3 (FI-026, Critical): a client price is never trusted.**
  - `Order.create` refuses any item that isn't a real, active product of an active, approved store, with 400 "… is no longer available". That includes items with no `productId`, unknown or inactive ids, and non-UUID ids (which used to give a 500).
  - The price **and the name** stored on the order come from the server row. `validateExternalItemPrice` and the "external/partner item" path are deleted.
- **H4 (FI-097): products from suspended, rejected, pending or inactive stores** are hidden from `Inventory.getProducts`/`getProduct` and refused by `Order.create`. The rule is `stores.is_active = true AND status = 'approved'`, the same one `Store.listActive` already uses.
- **H1 (FI-016, the known launch blocker): the no-driver timeout now cancels cash orders too.**
  - It moved from `server.js` to `orderStateMachineService.cancelNoDriverOrders`; the cron is a thin wrapper.
  - Cash orders get no refund (never charged), a "You have not been charged." message, and a restock.
  - The customer message is still a founder decision.
- **H6 (FI-099):** `recoverPaidOrdersStuckAtPaymentPending`, run by the `recover-stuck-paid` cron, finishes paid orders left at `payment_pending` exactly as the webhook would (`paid`, then `scheduled_for_morning` when closed, otherwise `pending_store_acceptance` with the admin alert). A failure goes to Sentry.
- **M8 (FI-107):** the webhook **and** the reconciliation job mark an order paid only if Paystack's amount equals the order total in cents and the currency is ZAR (`paystackService.amountMatchesOrder`). A mismatch is left unpaid and logged as CRITICAL. `verifyPayment` now returns `providerAmount`/`providerCurrency`.
- **M4 (FI-041):** transfer recipients use `type: "basa"` (South Africa), per Paystack's Transfer Recipient API. Not yet exercised against Paystack.
- **Sizes and stock (FI-113, second commit, founder request on PR #95):**
  - A product with sizes needs the item's size to be one of `flash_inventory.sizes`, and the stock check and decrement always run. Before, a missing size skipped both (an unknown size was refused, but as "out of stock").
  - A product with no sizes is capped at **10 per order** across all its lines, and a client size for it is ignored.
  - Tests: a missing size, an unknown size, and over-stock with a size and without one (the cap), in the unit tests and against real Postgres. The new integration check failed on the first commit's code.
  - Also found: FI-114 (the app always asks for a size, so it can't sell a sizeless product).
- **The audit:** every finding C1–L2 is recorded in `FOUND_ISSUES.md` §G (FI-092–FI-112). C3, H1 and M4 update FI-026, FI-016 and FI-041 in place; FI-065 is updated too.
- **Tests (written first):**
  - `orderClientPriceTrust.test.js` (C3), `realMoneyRecovery.test.js` (H1, H6) and `paymentAmountCheck.test.js` (M8, M4) failed 26 of 29 before the fix. The 3 that passed describe behaviour that was already correct.
  - The **integration** test `storeProductVisibility.test.js` (H4 + C3 against real Postgres) failed 8 of 9 against the old code.
  - `orderStoreAttribution.test.js` now uses real UUIDs, and its two "external item" cases became refusals. The `productPriceValidation.test.js` drift guard now asserts there's no client-price path.
- **Verified:** unit 844/844 (55 suites); integration 28/28 (5 suites) on a fresh local Postgres 17 test DB (after the sizes commit).
- **No migration, no new dependency.**
- **Founder action before merging:** checklist L-15 (Flash Closet's store must be approved and active, or its catalogue disappears).

## 2026-11-24 — v45 applied to production; MFA code moved to next week (`docs/v45-applied`)
- **v45 was applied by the founder on 2026-11-24 at 01:35 SAST**, outside the 06:45–19:45 awake window by founder decision (no traffic; it locks `admins` only). Verified at 01:39 SAST.
  - The step E record: https://github.com/VuyoMakasana/Flash-App/pull/92#issuecomment-7117592795. The second review: https://github.com/VuyoMakasana/Flash-App/pull/92#issuecomment-7116188335.
  - File sha `5b341cf5…`; BEFORE `83a42d48…`; AFTER `aefbc6af…` (79,132 bytes, 69 tables).
  - Backup `flash_public_20261124_012130_pre-v45.dump` (sha `dc36276a…`), verified by step C.
- **Readiness:** 69/69/0, verdict OK. **Advisor (01:57 SAST):** no ERRORs or WARNs; INFO `rls_enabled_no_policy` on 69 tables (+1 is `admin_mfa_recovery_codes`, expected).
- **Founder decisions:**
  - Flash Closet and partner stores must both receive orders and payments at launch, as separate orders, with no existing flow broken.
  - The MFA code (PR 3) moves to next week.
  - Kill switches (L0.5b) still come before any real money.
  - The real-money test is on Sunday 2026-11-29 (small amounts, refunded afterwards).
- **Updated:** `PROD_MIGRATIONS.md` §9 (the v45 row and details), `SCHEMA_BASELINE.md`, `PROJECT_STATE.md`, `LAUNCH_INFRA_CHECKLIST.md` (L-13: steps 1–2 done, steps 3–4 next week).

## 2026-11-23 — `DRIVER_TEST_MODE` switched off in production (docs only, on PR #92)
- **The founder set `DRIVER_TEST_MODE=false` in Render at 22:53 SAST.** The restart was verified in the Render logs (server running, admin panel mounted). New driver registrations start at `pending_documents` again (`models/Driver.js`). **FI-091 is fixed.**
- **Follow-up, new checklist L-14:** drivers who registered while it was on stay auto-approved, with placeholder documents (`file_name = 'test-mode-placeholder'`, shown in the panel as "Verified" with no file) and a `TEST_MODE_GRANT` subscription. The founder reviews them in the admin panel and rejects or suspends anyone who isn't a known tester.
- **Updated:** `FOUND_ISSUES` (FI-091 and the decisions summary), `SECRETS_INVENTORY`, `LAUNCH_INFRA_CHECKLIST` (L-6, new L-14), `PROJECT_STATE`.
- **Not touched:** the v45 SQL, its rollback and `SHA256SUMS` (their hashes are unchanged).

## 2026-11-23 — v45 admin TOTP schema, written and proven; NOT applied. MFA design and lost-phone runbook (#91, `launch/v45-admin-totp`)
- **v45 (`v45_admin_totp.sql`)** follows the v42–v44 pattern: BEFORE/AFTER header, `lock_timeout` 5 s / `statement_timeout` 60 s, `flash.file_sha`, a ledger row with the sha-mismatch refusal, one transaction, idempotent.
  - **`admins`** gains `totp_secret_enc` text (AES-256-GCM ciphertext `v<n>:iv:tag:ct`), `totp_enrolled_at` timestamptz and `totp_last_step` bigint, plus `admins_totp_check`: the secret and enrolment time are set together; a step exists only once enrolled, and is ≥ 0; the secret has the versioned format.
  - **`admin_mfa_recovery_codes`:** uuid PK; `admin_id` → `admins` ON DELETE CASCADE; `code_hash`, a hex-sha256 CHECK; `created_at`; `used_at`; `UNIQUE (admin_id, code_hash)`.
  - **Rule 9:** RLS on the new table, no policies, nothing granted.
  - **Guards check the schema only:** v42 (the ledger table), v43 (RLS on the ledger), v44 (the `feature_switches` table), and that `admins` has a uuid PK. Any partial or unexpected shape raises.
  - **Locks:** one ALTER takes ACCESS EXCLUSIVE on `admins` **first** (so the FK's lock never has to upgrade), held until COMMIT. No other existing table is touched. A re-run takes no lock.
  - **The rollback** drops the table, the CHECK and the three columns, and removes the ledger row. It warns that after PR 3, the MFA code must be reverted first.
- **Fingerprints:** BEFORE `83a42d48…` → AFTER `aefbc6affe4dc1b2041aaa318721620f4abf5289810b945dae11d013ce91ccd9` (79,132 bytes, 69 tables). The change: `admins` re-spelled with 3 columns and the CHECK; the new table plus its PK, FK, UNIQUE and RLS (−1 / +6 statements). File sha `5b341cf5…ac841d04`; rollback `d3bcd4b2…88e422e5`.
- **Proofs (all local, throwaway containers):**
  - **The founder-path rehearsal** (`rehearse.sh` on a restored baseline): apply; re-apply changes nothing; a wrong sha is refused with no change; the rollback returns exactly to the start; AFTER computed with `schema_delta.py apply`.
  - **`v45_rehearsal.sh`, 29/29:**
    - the fixture is production's post-v44 state, and its baseline hashes to BEFORE;
    - readiness 69/69/0 with verdict OK, and `anon` is denied;
    - every CHECK, FK and UNIQUE rule;
    - the replay-guard UPDATE and the single-use code UPDATE work exactly once;
    - a re-apply with MFA data present is byte-identical;
    - the wrong sha, the cascade, the rollback, a second rollback, and four guards;
    - **locks:** it applies while orders, users, drivers, stores, admin_actions and feature_switches are exclusively locked; the file takes **90 ms** inside its transaction; while `admins` is in use it gives up after `lock_timeout` and changes nothing.
  - **`schema_check.sh`:** a fresh `migrate.js` (now including v45) equals the new baseline.
- **Also:** `migrateV45` (`pool.end()` moved to it); `adminCoverage.js` excludes `admin_mfa_recovery_codes`; `SHA256SUMS`; `schema_check.sh`; `.gitignore`; `PROD_MIGRATIONS.md` (tools, the v45 check after step E, the §9 row), `SCHEMA_BASELINE.md`, `TESTING.md`.
- **The design** (`docs/ADMIN_MFA_DESIGN.md`, also in the PR description, for review before PR 3):
  - RFC 6238 (SHA-1, 6 digits, 30 s, ±1 step);
  - AES-256-GCM under the new `ADMIN_TOTP_ENCRYPTION_KEY`;
  - 10 recovery codes of 80 bits each, hashed, shown once;
  - the AdminJS gate and the enrolment page;
  - the API's password → challenge → code flow, with no token before the code;
  - every failure counts toward the lockout, and only a full login resets it;
  - the lost-phone runbook A/B/C.
- **Recorded from the founder (2026-11-23):**
  - PR #90 deployed at 21:50 SAST;
  - in Render: `NODE_ENV=production` and `APP_URL` exist, and **`DRIVER_TEST_MODE=true`** (new FI-091, High; checklist L-6);
  - **L-12 decided:** the morning cold start is accepted during TestFlight, and Render Starter comes before public launch (FI-090). New checklist **L-13** (the MFA rollout order).
- **Verified:** see the PR (unit and integration results on this head).
- **Founder actions:** the second review of v45, merge, then A–E plus the v45 check (`PROD_MIGRATIONS.md` §5). Review the MFA design. `ADMIN_TOTP_ENCRYPTION_KEY` waits for PR 3 (add it before merging PR 3).

## 2026-11-23 — Auth limiter once, unused admin limiter deleted, secrets inventory, keep-awake finding (#89, `launch/fixes-and-secrets-inventory`)
- **PR #88 deployed and verified (founder, 2026-11-23):**
  - `ADMIN_SESSION_SECRET` was added in Render before the merge;
  - the deploy went live at 20:46 SAST, with `[AdminPanel] Mounted at /admin-panel` logged at 20:46:17;
  - the founder logged in and navigated without being logged out, which confirms the Secure cookie works behind Render's TLS.

  FI-088 is fixed and verified; checklist L-11 is done.
- **FI-087, fixed:** removed `router.use(authLimiter)` from `routes/authRoutes.js`. `server.js`'s `app.use("/api/auth/", authLimiter)` is now the only mount, so a customer gets 10 attempts per 15 minutes, not 5. `tests/unit/clientIp.test.js` now expects a step of 1 per request (it was 2).
- **FI-089, fixed (founder decision: delete):** removed `adminAccountLoginLimiter` and its export from `middleware/rateLimiter.js`. `normalizeAdminEmailKey` is kept, because `adminPasswordResetLimiter` uses it. Comments in `rateLimiter.js` and `services/adminLoginLockout.js` are reworded.
- **New test, `tests/unit/authLimiterOnce.test.js`** (written first, failing 6/6 before the fix). It checks:
  - exactly 10 attempts (remaining 9 … 0), and the 11th gets 429 with the standard message;
  - two auth routes share one counter at a step of 1;
  - another client is unaffected;
  - there's exactly one mount;
  - the deleted limiter isn't exported, and nothing in `backend/src` mentions it.
- **`docs/SECRETS_INVENTORY.md` (new):** every variable the backend reads, names only. For each: what it protects, where it's set, when it was added (where known), what happens without it in production, and how to rotate it. Code checks while writing it found that:
  - `APP_URL` is required for card payments in production;
  - `DRIVER_TEST_MODE=true` auto-approves new drivers;
  - `PAYMENT_METHOD_ENCRYPTION_KEY` can't be rotated without a re-encryption migration.

  It flags the **pending database password rotation**, with the safe order.
- **FI-090 (new, High, founder-reported):** Render answers the pinger with 429 while the free service is asleep, and the service doesn't start (2026-11-22, 06:05 and 06:15 SAST). Once awake, the pinger keeps it awake (2026-11-21, 14:09–20:10). The decision is new checklist item **L-12**: Render Starter (about US$7/month) before public launch, or accept the morning cold start during TestFlight. `CRON_JOBS.md` no longer claims the 06:05 ping wakes the server.
- **Verified:** unit 800/800, integration 18/18 on `bdbb203`; CI green. **Merged as PR #90 and deployed (founder): live 2026-11-23 21:50 SAST, admin panel mounted.**
- **Founder actions:** decide L-12; confirm `NODE_ENV=production` and `DRIVER_TEST_MODE` in Render (SECRETS_INVENTORY "Check these first"); rotate the database password.

## 2026-11-21 — Admin hardening: real client IP for rate limits, session cookie and secret, role, lockout, dummy hash (#87, `launch/admin-hardening`)
- **A0 / FI-088 (High), fixed:** with `trust proxy 1` and production's 3-entry `X-Forwarded-For`, `req.ip` was the right-most entry, a Render-internal proxy. Every per-IP limiter keyed on it. `middleware/clientIp.js` (mounted first) now sets `req.ip` from `CF-Connecting-IP`, on Render only and only if it's a valid IP; `X-Forwarded-For` is never used for the key. Tests use the real header shape: separate clients, the same client across edges, and spoofing via `X-Forwarded-For` and `True-Client-IP`.
- **A2:** the cookie is `flash_admin_session`, httpOnly, Secure in production, SameSite=Strict, 8 h, and the session id is regenerated at login.
- **A3:** `ADMIN_SESSION_SECRET` (32+ characters, not `ADMIN_JWT_SECRET`) is required in production. Without it the panel doesn't mount (404) and the API is unaffected.
- **A4:** `role = 'admin'` only, and create, delete and bulk delete are off on `drivers`.
- **A1b:** a per-account lockout (5 failures in 15 min, express-rate-limit's `MemoryStore`) shared by both admin logins.
- **A7:** a dummy-hash comparison for unknown emails. Both logins share `services/adminCredentials.js`.
- **Stamp-file test** added (held from #86).
- **Found:** FI-087 (`authLimiter` applied twice; open), FI-089 (the per-account limiter was never wired; superseded).
- **Verified:** unit 794/794, integration 18/18; a live production-mode run (no secret: panel 404, API 200; with it: cookie flags, a new session id over a planted one, the shared lockout returning 429).
- **Founder action:** add `ADMIN_SESSION_SECRET` in Render **before** merging (checklist L-11).

## 2026-11-21 — v44 applied to production; readiness evidence kept per run (`docs/v44-applied`)
- **v44 applied by the founder on 2026-11-21 at 14:17 SAST.**
  - Steps A–E passed; verified at 14:19 SAST.
  - The step E record is on PR #85: https://github.com/VuyoMakasana/Flash-App/pull/85#issuecomment-7063019801.
  - File sha `332926f4…`; BEFORE `689f03b4…`; AFTER `83a42d48…`.
  - Backup `flash_public_20261121_140851_pre-v44.dump` (sha `94563bd5…`), verified by step C.
- **Readiness:** 68/68/0, `postgres` defaults = `postgres` + `service_role`, verdict OK.
- **Advisor (15:04 SAST):** no ERRORs or WARNs; INFO `rls_enabled_no_policy` on 68 tables (expected).
- **Fix:** `R-RlsReadiness.ps1` saved to a fixed file name, so the post-v44 run overwrote the pre-v43 readiness file. It now saves to `rls_readiness_<yyyyMMdd_HHmmss>.txt` (or `rls_post_v43_<…>.txt`) through the new `Get-FlashStampedFileName`, so every run is kept.
  - It's verified under PowerShell 5.1: exact format, distinct names a second apart, and refused path-like names.
  - Scripts only, nothing under `backend/`: the jest test for it is held for the next backend PR, because this PR may not touch `backend/`.
- **Updated** `PROD_MIGRATIONS.md` §9, `SCHEMA_BASELINE.md`, `PROJECT_STATE.md` and the older WORKLOG heading, so that none says v44 is pending.

## 2026-11-21 — L0.5a: v44 `feature_switches` written and proven locally; NOT applied by that PR (#84, PR #85, merged; **applied by the founder 2026-11-21 14:17 SAST**, see the entry above)
- **v44** creates `public.feature_switches`:
  - `key` text, the primary key, with a CHECK limited to the 8 known keys;
  - `enabled`, `updated_at` and `updated_by`. `updated_by` has no foreign key, so v44 locks no existing table; the audit trail goes in `admin_actions` in L0.5b.
  - There is no message column; messages live in code.
  - RLS on, no policies, no grants (rule 9).
  - Seed: on for `card_payments`, `new_orders`, `cash_orders`, `store_portal_writes` and `signups`; off for `driver_payouts`, `premium` and `boosts`. The seed uses `ON CONFLICT DO NOTHING`, so a re-run never resets a flipped switch.
  - Rollback drops the table and the ledger row.
- **BEFORE `689f03b4…` → AFTER `83a42d48…`.** The change is 3 statements: the table with its CHECK, the PK, and RLS. File sha `332926f4…`.
- **Found while writing:** a guard on ledger *rows* would make step D's schema-only rehearsal always fail. v44 checks a schema fact instead, and the rule is now in `PROD_MIGRATIONS.md` §4.
- **Proofs:**
  - the founder-path rehearsal;
  - `v44_rehearsal.sh` on production's post-v43 state: seeds; readiness 68/68/0; a flipped switch survives a re-apply; wrong sha refused; rollback; guards; applied while `orders`, `users` and `admins` were exclusively locked;
  - unit, integration and the schema check.

  `adminCoverage.js` records the table as intentionally not a default AdminJS resource.
- **Not applied.** Next: the founder's second review, then A–E. L0.5b only after that.

## 2026-11-21 — L0.4: cheap /health, protected /health/db, driver withdrawals closed, rule-11 CI check (#82, `launch/l0-4-health-payouts`)
- **`GET /health`** is now liveness only: `200 {"status":"ok"}`, no-store, no database, no version, no Redis status; mounted before the request logger. It used to run `SELECT 1` through the pool on every call, with no rate limit.
- **`GET /health/db`** (new):
  - the `X-Health-Token` header is compared in constant time against `HEALTH_CHECK_TOKEN`;
  - a wrong or missing token, or no token configured, gets the normal 404;
  - the result is cached for 15 s, and concurrent requests share one query;
  - it returns only `{database, latencyMs}`, with 503 on error;
  - it's never logged, and the logger also redacts `x-health-token`.
- **FI-086 fixed:** `POST /api/drivers/wallet/payout-request` started a live Paystack transfer. It now refuses (`403 WITHDRAWALS_DISABLED`) behind `requireApprovedDriver`, before any database write or Paystack call; the old handler is removed and `PayoutService` kept for L3. The driver app has no withdraw button.
- **Rule 11 CI check** (FI-085), plus a fix to the rule-9 regex, where `public.` matched any character.
- **Docs:** the pinger setup and free-hours maths (`CRON_JOBS.md`, `LAUNCH_INFRA_CHECKLIST.md` L-10, L-3 note).
- **Founder action:** add `HEALTH_CHECK_TOKEN` in Render, then set up the two cron-job.org jobs.

## 2026-11-21 — v43 applied to production; FI-081 fixed (`docs/v43-applied`)
- **v43 applied by the founder on 2026-11-21 at 11:09 SAST.**
  - Steps A–E and `R-RlsReadiness.ps1 -PostV43` all passed; verified at 11:12 SAST.
  - The step E record is on PR #80: https://github.com/VuyoMakasana/Flash-App/pull/80#issuecomment-7060545953.
  - File sha `4c26cb10…`; BEFORE `4355621a…`; AFTER `689f03b4…`.
  - Backup `flash_public_20261121_105627_pre-v43.dump` (sha `eeba7469…`), verified by step C.
- **Post-check:** `rls_enabled=67`, `tables_with_anon_or_auth_privs=0`, `postgres` defaults = `postgres` + `service_role` only, verdict OK.
- **Advisor:** no ERRORs; both `pg_graphql` WARNs 67 → 0; INFO `rls_enabled_no_policy` on 67 tables (expected).
- **Live check:** `/api/inventory` 200; jobs ran with no permission or RLS errors.
- **FI-081 → Fixed.** The remaining accepted gap is `supabase_admin`'s default ACLs.
- **New FI-085 (Low):** `PUBLIC` `EXECUTE` on new functions; none exist today.
- **New rule 11** (`PROD_MIGRATIONS.md` §1): every migration that creates a function revokes `EXECUTE … FROM PUBLIC` and grants nothing to `anon`/`authenticated`.
- **Updated** `PROD_MIGRATIONS.md` §9, `SCHEMA_BASELINE.md` §10, `PROJECT_STATE.md` and older `WORKLOG.md` lines, so that none says v43 is pending.
- Docs only.

## 2026-11-21 — v43 RLS lockdown written and proven locally; NOT applied by that PR (#73, PR #80, merged; **applied by the founder 2026-11-21 11:09 SAST**, see the entry above)
- **Repo search before writing:** nothing in the backend, either app, the store portal or the scripts uses supabase-js, an anon or publishable key, Storage, Realtime, auth, or REST/GraphQL. The only Supabase hits are the Postgres connection string, a dashboard link, the never-run `test-db.js`, a test fixture, the pooler-host check, and the read-only Supabase MCP dev tool.
- **Non-table objects in `public`** (baseline and `migrate.js`): 0 sequences, 0 functions or procedures, 0 views, 0 triggers; 1 enum type (`order_status_enum`, not touched).
- **v43:**
  - RLS on all 67 tables, with no FORCE and no policies;
  - revoke `anon`/`authenticated` on tables, sequences and functions;
  - revoke them from `postgres`'s default privileges in `public`;
  - guards: an exact table set by name (67 on production; 64 = the 67 minus the 3 settlement orphans on fresh/CI), and the applying role keeping access;
  - an in-transaction proof, then the ledger row.

  The rollback disables RLS and removes the ledger row; it never re-grants. AFTER is `689f03b4…`; the change is exactly 67 `ENABLE ROW LEVEL SECURITY` statements.
- **Proofs:**
  - the grant rehearsal on production's real grant state passed;
  - the backend-role integration test passed;
  - rule 9 and the post-v43 evaluator are unit-tested.

  `R-RlsReadiness.ps1 -PostV43` is the check after step E.
- **Not applied.** Next: the founder's second review of the SQL, then A–E.

## 2026-11-21 — v42 applied to production; records updated (`docs/v42-applied`)
- **v42 applied by the founder on 2026-11-21 at 07:55 SAST.**
  - Steps A–E all passed; verified at 09:38 SAST.
  - The step E record is on PR #72: https://github.com/VuyoMakasana/Flash-App/pull/72#issuecomment-7059420526.
  - File sha `b4dd4c84…`; BEFORE `697134af…`; AFTER `4355621a…`.
  - Backup `flash_public_20261121_074206_pre-v42.dump` (sha `f8d8b5a3…`), verified by step C.
- **Security advisor:** no ERRORs. The two `pg_graphql_*_table_exposed` WARNs went from 66 to 67, because `schema_migrations_ledger` inherited `postgres`'s default grants. v42 predates rule 9; accepted, not rolled back. FI-081 is noted: v43 must cover all 67 tables.
- **Recorded:** the Supabase free plan has no backups (`LAUNCH_INFRA_CHECKLIST.md` L-9; `PROD_MIGRATIONS.md` §6). Step B is the only backup.
- **`.gitignore`:** `flash-store-portal/.env` can no longer be committed.
- **Updated** `PROD_MIGRATIONS.md` §9, `SCHEMA_BASELINE.md` §10 and `PROJECT_STATE.md`, so that none says v42 is unapplied.
- Docs and `.gitignore` only.

## 2026-11-21 — v43 decisions and standing rules recorded (#73, `launch/v43-decisions`)
- **Founder decisions for v43:**
  - the rollback disables RLS only and never re-grants `anon`/`authenticated`;
  - `service_role` stays as is, and its key must never be in the apps, the website or the repo;
  - default privileges owned by roles we can't alter (e.g. `supabase_admin`) are an accepted, recorded gap. They only apply to objects that role creates.
- **Standing rules** (`PROD_MIGRATIONS.md` §1, rules 9–10; `WORKFLOW.md` §1):
  - every migration that creates a table enables RLS on it and grants nothing to `anon`/`authenticated`;
  - every step E records the Supabase security advisor's result.

  `E-Verify.ps1` now prints that reminder.
- **v43 is still not written.** It waits for the readiness check (OK) and v42's A–E. (v42's A–E passed on 2026-11-21. v43 was then written in PR #80 and **applied on 2026-11-21 at 11:09 SAST**.)

## 2026-11-21 — Launch plan L0.3: cron audit, FI-014, logging, awake window (#75, `launch/l0-3-cron-window`)
- **FI-014 root cause confirmed:** Render runs the root `server.js`, which requires `src/server.js`. There, `require.main === module ? startServer() : createApp()` ran `createApp()` at require time, registering all 16 crons; then `startServer()` registered all 16 again.
  - Also found: the first set captured an `io` that never listened, so its socket emits reached no one.
  - Also found: graceful shutdown closed that non-listening server, not the live one.
- **Fix:**
  - `src/jobs/cronRunner.js`: register once per process; start/finish/fail logs; no overlap; SAST daily slots inside 06:45–19:45; startup catch-up for daily jobs.
  - `createApp({ withCronJobs })`, so only `startServer()` asks for crons.
  - Lazy exports.
  - The escalation claim UPDATE.
  - The 4 out-of-window daily jobs moved to 06:50–06:56 SAST; the morning release stays at 07:00 (explicit SAST).
  - Audit: `docs/CRON_JOBS.md`.
- **Found:** FI-073 lead. Startup blocks the event loop for about 54–69 s locally on `main` too, longer than the 5 s DB connect timeout. Recorded; to fix in L1.
- **Verification:** see PR.

## 2026-11-20 — FI-081 raised to Critical; v43 readiness check (#73, `launch/v43-rls-readiness`)
- **Founder-reported (2026-11-20):**
  - The Supabase advisor confirmed `rls_disabled_in_public` (ERROR) on all 66 tables.
  - The founder disabled the Data API; the waitlist still works, and that warning cleared.
  - `pg_graphql_anon_table_exposed` and `pg_graphql_authenticated_table_exposed` remain, on 66 tables each.
  - No app uses supabase-js, the anon key, or REST/GraphQL.
- **FI-081 → Critical**, mitigated by the Data API being off. The fix is v43: RLS on every `public` table, revoke from `anon`/`authenticated`, default privileges. It is a **proposal under review, not written**.
- **New:** `scripts/prod-migrations/R-RlsReadiness.ps1` + `rls_readiness.sh`, a read-only check that the backend role stays exempt from RLS on every table. Verified locally only, on a prod-shaped DB with Supabase-like roles; see PR.
- **New FI-083 (High):** Supabase is in Frankfurt and Render in Oregon, so every query crosses the Atlantic. Added `LAUNCH_INFRA_CHECKLIST.md` **L-8** (move `Flash-App` to Render Frankfurt).
- **PR #72 merged and deployed** (`09bf0d3`). The founder posted the second-review comment on it. **v42 was not yet applied at that point**; the founder ran A–E next. (**Applied 2026-11-21 07:55 SAST**, see the 2026-11-21 v42 entry.)

## 2026-11-20 — Launch plan L0.2: production migration process (#71, PR #72, merged)
- **Process approved by the founder** with six changes. All six are implemented, and the process is documented in **`docs/PROD_MIGRATIONS.md`**:
  - BEFORE/AFTER header fingerprints;
  - the ledger hash passed as `-v file_sha`;
  - step D's git and PR-hash pre-checks;
  - PowerShell-only steps A–E through `docker run`;
  - backup location, retention and encryption;
  - a second review before step D.
- **v42 (approved):** `schema_migrations_ledger (version text PK, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`, as a standalone file. `migrateV42` only runs that file. There is a guarded rollback file.
  - Baseline: `697134af…` (66 tables) → `4355621a…` (67 tables). The change is exactly the new table and its PK.
- **v42 was not applied to production by that PR.** The founder applied it with steps A–E on **2026-11-21 at 07:55 SAST** (see the 2026-11-21 v42 entry).
- **Found while building it:** a restored copy of production re-spells 2 CHECK constraints (FI-082). That's why steps C and D compare like with like, or compare deltas. Also recorded FI-081 (no RLS on `public`; Supabase Data API exposure unverified; founder check).
- **WORKFLOW.md:** the launch plan, the founder decisions, the per-fix process and the deferred list are recorded; rule 3 now requires a second review.
- **Verification:** local throwaway containers only; production was never contacted. See PR #72.

## 2026-11-20 — Launch plan L0.1: local/test isolation (#69, PR #70, merged)
- **Added:**
  - A jest `setupFiles` bootstrap that refuses any run whose `DATABASE_URL` host isn't `localhost`, `127.0.0.1` or `::1` (or that matches a production marker), or that holds a **live** Paystack key.
  - `backend/.env.test.example` (`backend/.env.test` is now git-ignored; it wasn't before).
  - `docker-compose.test.yml`: Postgres 17, `127.0.0.1:55432`, tmpfs.
  - npm scripts `test:db:up` / `test:db:migrate` / `test:db:down` (the migrate helper is guarded the same way).
  - `docs/TESTING.md`.
- **Test-first:** `tests/unit/testEnvGuard.test.js` failed before the fix (`Cannot find module`) and passes after (14 tests, including jest wiring and child-process runs of the bootstrap).
- **Verified locally against Postgres 17.12 only:** migrate v1–v41 with no v41 skips; unit 637/637 (44 suites); integration 7/7 (2 suites). A full run with a remote URL, and a full run with a live key, were each refused before any test executed.
- **FI-004:** mitigated.
- **No runtime change.**

## 2026-11-20 — Phase 3: cleanup (`foundation/cleanup`)
- **Deploy diagnosis** (founder, from Render): the backend (`rootDir=backend`) auto-deploys only for `main` commits that touch `backend/` and pass CI.
  - `4de9d57` (CI only) and `abcfa49` (docs/settings only) were skipped by design.
  - `9b20249` was blocked by the old Secrets Scan failure.
  - The store portal deployed all three.
  - **My earlier top hypothesis (Render waiting on queued, zero-run check suites) was wrong**, and the founder's evidence replaced it.
  - Recorded in WORKFLOW §3 and LAUNCH L-2a.
  - New issues: FI-079 (a stuck check-run record) and FI-080 (unused GitHub apps).
- **Local branches** (List A): `git branch -d` deleted 37 of the 38 approved merged branches.
  - It refused `multi-tester-readiness`: it has 4 commits its remote lacks, all 4 already in `main`. Needs `-D`, which is a founder call.
- **Worktrees:** removed `ci-secrets-scan` and `main-adminjs-fix`, without `--force`, both clean; deleted the `status-check` branch.
  - `agent-acb9bacfac06dd01a` is waiting for the founder to move its pentest-report copy out.
  - `agent-a6598502319f8f63f` and `feature-storefront-port` are kept untouched.
- **Kept all 33 unmerged branches** (List D).
- **Docs** (List E): added `docs/audits/INDEX.md` and historical-log banners on `README.md` and `HOW_TO_RUN.md`; **no files moved**.
- **GitHub:** 8 labels to be created; 27 issues drafted for founder approval (List F).
- **Remote merged branches** (List B) are left for the founder to delete in the GitHub UI.
- **Follow-up (2026-11-20, founder-approved):**
  - The founder moved **both** pentest-report copies out of the repo. `.gitignore` now blocks `SECURITY_SELF_PENTEST_REPORT*.md`, and INDEX.md and PROJECT_STATE.md note that the report is kept outside the repo.
  - Worktree `agent-acb9bacfac06dd01a` and its branch removed, without `--force`, clean.
  - `multi-tester-readiness` deleted with `-D` after `git cherry` showed 0 outstanding commits.
- **Context recorded:**
  - A live Paystack key exists (Render env only); card payments stay OFF in the apps. FI-041 and FI-062 now read "latent until card payments are switched on in the app".
  - iOS-only launch: FI-019's Android `FOREGROUND_SERVICE` part is out of scope for launch, and FI-033's iOS external-checkout item is flagged as launch-relevant.
- **GitHub:**
  - Milestone **iOS launch** (#1) created, with no issues assigned.
  - **29 issues created (#40–#68)** with labels, verified against GitHub (29 open, 0 on a milestone, labels match exactly).
  - Issue numbers added to `FOUND_ISSUES.md`.

## 2026-11-19 — Phase 2: guardrails (`foundation/guardrails`)
- **Added:**
  - `docs/WORKFLOW.md`, `docs/FOUND_ISSUES.md` (69 items: condition-5 hazards, re-verified audit findings, N-1–N-21, schema-baseline items, founder-reported Render findings), `docs/APP_STATES.md` (money/order app-state standard, with today's backend and client error behaviour documented first), `docs/WORKLOG.md`;
  - PR and issue templates;
  - `.claude/settings.json` deny/ask rules;
  - a "Read first" pointer in `CLAUDE.md`.
- **Plan change:** Phase 5A (app state inventory, read-only) added after Phase 5.
- **Found while writing APP_STATES.md:** FI-059 (`validate()` uses `err.param`, undefined on express-validator 7.3.2).
- **Found checking why Render did not deploy PR #36:** FI-077. The CI Secrets Scan failed on **every push to `main`** (TruffleHog base == head); 8 of 8 recent `main` runs failed on that job alone. **Fixed separately in PR #37** (approved, merged first); verified on `main` push run #128 (`4de9d57`): all 4 jobs passed, Secrets Scan `commits_scanned: 2`, 0 secrets.
- **Added FI-078** (Medium): the scan's `--only-verified` lets unverifiable leaked credentials pass CI; revisit in Phase 8.
- **Started `docs/LAUNCH_INFRA_CHECKLIST.md`** (L-1 branch protection on `main`, L-2 fix the Secrets Scan, …).
- **Verification:** documentation and config only, so no runtime change.
  - Deny rules tested live, with harmless `--help` forms only: `gh pr merge`, `git rebase`, `git reset --hard`, `git clean`, `rm -rf`, `rm -r`, `supabase`, `npx supabase` and `render` were all denied.
  - The Supabase and Render MCP tools became unavailable in-session once the file was saved.
  - Ask rules not exercised.
  - **Confirmed via `/permissions` on 2026-11-19** (run and reviewed by the founder) for the rules that existed then: 43 deny, 8 ask (commit `5b39eab`). The founder also removed the local allow `Bash(git stash *)` from `.claude/settings.local.json`.
  - **Also confirmed via `/permissions` on 2026-11-19** (second check, run by the founder after the session reloaded them): the additions in `7c6c223` (every `git push` → ask; deny `git reset --hard`, `git clean`, `rm -r`/`-rf`, `supabase`, `npx supabase`, `render`; ask `git branch -D`, `git restore`, `git checkout --`, `psql`, `pg_dump`, `pg_restore`) and the `PowerShell` tool deny (`22d2acc`). Final totals: 52 deny, 16 ask.
  - **`PowerShell` tool denied entirely** (`/permissions` lists rules, not tools; the AI session confirmed it has a PowerShell tool). All shell commands now go through Bash, where the Bash rules apply.

## 2026-11-19 — Schema baseline, fix N-18 (PR #36, merged)
- Production schema baseline committed (normalized, secret-scanned).
- Migration v41 brings fresh DBs to production's definition, proven a zero-DDL no-op on production's schema.
- `scripts/schema-baseline/schema_check.sh` added.
- **v41 has NOT been run on production.**
- **Verification:** 8 local proofs plus an independent review (`docs/SCHEMA_BASELINE.md` §11); CI green on Postgres 15.
- **Open:** `migrate.js` is unsafe on production (FI-060); Supabase-tooling DDL outside review (FI-061); Phase 6 items FI-068 and FI-069.

## 2026-11-19 — Phase 1 Part A: independent verification (PR #35, merged)
- A fresh subagent re-checked 25 claims: 18 confirmed, 4 with wrong lines or timing, 3 partially correct.
- `PROJECT_STATE.md` corrected and checked against the confirmed payment model.

## 2026-11-18 — Phase 1: `PROJECT_STATE.md` (PR #34, merged) + docs PRs #16, #25 merged
- Read-only re-audit of `main`.
- PRs #16 (squatted-email proposal) and #25 (payment-model audit) merged as documents only.
