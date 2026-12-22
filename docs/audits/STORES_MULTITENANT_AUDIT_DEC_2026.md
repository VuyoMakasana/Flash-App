# Stores and multi-store audit (December 2026)

**Date:** 2026-12-22. **Branch:** `docs/stores-multitenant-audit`, from `main` at `9b5571c`.
**Type:** read-only audit. No code, schema, setting or behaviour was changed. No production, Render, Supabase or Paystack access was used. Everything below comes from reading the code in this repo and the local schema. Where something can only be confirmed in production, on a phone or with Paystack, it says **"I could not verify this."**

**Severity scale**
- **Critical:** breaks a founder hard rule, sends money or a driver to the wrong place, or blocks partner stores outright.
- **High:** a store or customer gets stuck or loses an order, or a crash has no safety net.
- **Medium:** wrong or confusing behaviour with a workaround, or latent until a second store does something.
- **Low:** tidy-up, wording or test gaps.

New issues are recorded in `docs/FOUND_ISSUES.md` section AC (FI-312 to FI-325). Existing FIs are referenced, not duplicated.

---

## 0. Summary for the founder

1. **The Feed is stable and well protected.** I found no way for a store-feed failure to crash the backend or the portal. The customer Feed screen is defensive, but the app has **no crash screen (error boundary)**. Any render error anywhere closes the app. The customer and driver app tests also **never run in CI**. Neither is caused by the Feed, but both are the main gaps in keeping it stable.
2. **A non-technical shop owner cannot get from sign-up to a first order alone today.**
   - There is no page to set the logo, banner, description or shop location. The admin types these in as text.
   - The bank details page is hidden.
   - The store gets **no alert when an order arrives**. If the portal isn't open, the order is auto-cancelled after 15–30 minutes.
3. **Customers never see which store an item comes from**, except in the Feed. No store page exists, and a customer can't browse one store's items. Store isolation in the backend is solid: every store route takes the store from the login token, never from the request.
4. **A multi-store cart cannot be checked out.** The cart accepts the items, but checkout refuses with "Your basket contains items from more than one store". The app can't tell the customer which items are from which store. Nothing downstream (driver, tracking, cancellations, returns) supports more than one store per order. `order_stops` exists but is an unused table.
5. **Money breaks your rule as soon as a partner store sells.**
   - Card payments: the **whole** payment lands in Flash's Paystack balance. There are no subaccounts and no split.
   - Cash payments: the driver collects the store's money in cash.
   - No store is ever paid (FI-093). The store bank page creates a *transfer recipient* (Flash pays later), which is the opposite of the split-payment design you chose.
   - Commission is stamped once, at completion, and never adjusted for refunds or returns.
6. **Delivery fee:** the logic today is R90 within 5 km, else R180, with the driver getting 75%. Section 6 lists three options for R200/R250 multi-store pricing, with the driver's pay under each. The decision is yours.
7. **FI-094 is still open:**
   - The pickup *text* now comes from the store.
   - The pickup *coordinates* are always Flash Closet's. A partner order sends the driver, auto-match and the fee calculation to the wrong place.
   - It blocks any real partner-store order.
8. **The 2026-08 blueprint is mostly outdated.** The store portal, store logins and per-store products were built differently from what it planned. Section 8 answers the 7 ADF questions and gives a PR-by-PR plan of about 26–35 developer days, with three founder decisions (cash for partner stores, the multi-store fee, partial rejection) and one Paystack answer as gates.

### All findings, ranked

| # | Sev | Finding | Part | FI |
|---|---|---|---|---|
| S-01 | **Critical** | Card payments for partner-store items go wholly into Flash's Paystack balance (no split), breaking "Flash never holds other people's money" | 5 | FI-093 |
| S-02 | **Critical** | Cash orders for partner-store items: the driver collects the store's item money in cash, which split payments can't cover | 5 | **FI-312** |
| S-03 | **Critical** | Partner-store pickup coordinates are Flash Closet's (driver, auto-match, fee distance) | 7 | FI-094 |
| S-04 | **Critical** (for multi-store) | A mixed-store cart is accepted by the app, then refused at checkout with no way to tell which items to remove | 4 | **FI-314** |
| S-05 | **High** | Stores get no email or push for a new order; unaccepted orders auto-cancel after 15–30 min | 2 | **FI-313** |
| S-06 | **High** | Products sent to the app carry no store id, name or logo: no store shown on Home, Product, Cart, Checkout or Orders; no store page; can't shop one store | 3 | **FI-314** |
| S-07 | **High** | Customer app has no error boundary: any render error closes the app | 1 | **FI-318** |
| S-08 | **High** | Customer and driver app tests (including the Feed tests) are not run in CI | 1 | **FI-319** |
| S-09 | **High** | No store profile page: logo, banner, description, address and shop location can only be typed in by an admin; location isn't asked at sign-up | 2 | **FI-321** |
| S-10 | **High** | Bank details page hidden (the `/banks` call fails on the test Paystack key), and the page builds a payout recipient, not a split subaccount | 2, 5 | FI-093 |
| S-11 | Medium | Admin "Reject" and "Suspend" store never save the reason (same GET-without-body cause as FI-307), and a rejected applicant gets no email | 2 | **FI-315** |
| S-12 | Medium | Privacy: the store-approval failure log prints the owner's email address | 2 | **FI-316** |
| S-13 | Medium | Store commission is never adjusted when an order is refunded or returned; cancellation store shares are recorded but never paid | 5 | **FI-317**, FI-110 |
| S-14 | Medium (latent) | A promotion from any store discounts every store's items | 3, 5 | FI-206 |
| S-15 | Medium | Store category is free text, but app chips match exact words (Men/Women/Sports/Casual): partner items only show under "All" | 2, 3 | **FI-320** |
| S-16 | Medium | Set-password needs a 96-character code pasted from the email: hard on a phone | 2 | **FI-322** |
| S-17 | Low | Sign-up wording: "You get an email either way" is false; "goes live" timing is wrong; a duplicate email is silently accepted | 2 | **FI-322** |
| S-18 | Low | `orders.store_paid = true` is set on every card payment; it means "items paid for", not "store was paid" | 5 | **FI-323** |
| S-19 | Low | `order_stops` is an unused table; several code comments still say "there is no multi-vendor stores concept" | 4 | **FI-324** |
| S-20 | Low | No unit tests for `storeFeedController` (integration tests cover it) | 1 | **FI-325** |
| S-21 | Low | Storefront list `limit`/`page` are not validated (`:storeId` already FI-048) | 3 | **FI-325** |
| S-22 | Low | Open Feed items FI-304, FI-305, FI-306, FI-308, FI-311 (unchanged) | 1 | existing |

---

## 1. Store Feed stability (Feed is ON in production)

I could not verify the production switch state myself. I am relying on your message that `feed` is on.

### 1.1 What stores use, and how it's protected

| Piece | Code | Protection found |
|---|---|---|
| Portal Feed page | `flash-store-portal/src/pages/FeedPage.jsx` | `FeedPage.test.jsx` (~30 tests) runs in CI (portal job: tests + build + audit). |
| Store-feed API | `backend/src/routes/storeFeedRoutes.js`, `controllers/storeFeedController.js`, `models/StoreFeedPost.js` | See below. |
| Admin moderation | `backend/src/adminPanel.js` (feed remove/restore), `services/feedAccess.js` | Unit `adminFeedModeration` (13). Integration `feedModeration` (11). Restore shipped in #148. |
| Customer Feed | `routes/feedRoutes.js`, `controllers/feedController.js`, `models/Feed.js`; app `screens/FeedScreen.js` | Unit `feedAccess` (11), `feedController` (11), `feedText` (12). Integration `feedPhase1` (24), `feedStorePostsMigration` (13). App tests exist but **don't run in CI** (S-08). |

**Store-feed API protections**
- Every route sits behind `authenticateStore → requireOwnStore → requireStorePasswordCurrent → requireStoreRole('owner','store_manager')`.
- Writes add `requireFeature('store_portal_writes')`, `storeWriteLimiter`, `validateId` and a one-image upload limit (10 MB).
- Every query in `StoreFeedPost.js` is scoped by `fp.store_id = $storeId` taken from the token. Edits lock the row (`FOR UPDATE`).
- The photo type is checked by its file signature (JPG/PNG) and the tagged products must be the store's own, both before upload. A refused upload is thrown away.
- Admin-removed posts return 409 `POST_REMOVED`.
- Limits: 5 photos and 6 products per post.

**Customer Feed protections**
- `GET /api/feed` only shows posts that are active, not removed by an admin, and from an active, approved store (`POST_IS_VISIBLE`).
- Pages hold 20 posts.
- The response keeps the fields older app versions read (`user_name` = store name, `user_id` null, buyable `tagged_products`) and adds `photos`, `store {id, name, logo_url}` and `products`.
- When the switch is off, `GET` returns an empty page with `feed_enabled: false` and writes return 503 (the `feed` switch fails closed).

### 1.2 Could a store-feed failure crash something?

- **Backend: no path found.**
  - Every controller is wrapped in try/catch and returns 500.
  - `StoreAction.log` can't throw (it has its own catch).
  - Report emails are sent after the response, with a catch.
  - `server.js` has an `unhandledRejection` handler.
  - Uploads are size-limited.
- **Store portal: no path found.** API errors show as messages, and the page is covered by CI tests. I did not test it on a real phone.
- **Customer app: no known path, but no safety net.**
  - `FeedScreen` guards every field: optional chaining, `|| 0`, `Array.isArray`.
  - However, `App.js` calls `Sentry.init` but has **no error boundary** (no `Sentry.wrap` or `ErrorBoundary`). If any screen throws while rendering (Feed or not), the whole app closes instead of showing a "something went wrong" screen (S-07).
  - Whether those crashes reach Sentry depends on FI-263 (Sentry DSN missing in EAS). **I could not verify this.**
- **Regression risk:** the customer app's Feed tests (`FeedScreen`, `FeedScreenOffline`, `FeedReportSheet`, `BlockedAccounts`) only run when someone runs them by hand. The CI "mobile" job only installs packages and runs `npm audit` (S-08). A change to the Feed response that breaks the app would pass CI.

### 1.3 Proposed (not built)

1. **Run the customer and driver app jest suites in CI** (S-08). This is a CI change, so it needs your approval. No new dependencies.
2. **Add a crash screen** with `Sentry.ErrorBoundary` around the navigator (S-07). It uses the Sentry package already installed. The app shows "Something went wrong, tap to reload" instead of closing. This is a customer OTA.
3. **Add a contract test** that builds a `GET /api/feed` response from the backend's `toCustomerPost` and renders it in `FeedScreen`, so a backend field change that breaks the app fails a test.
4. **Add `storeFeedController` unit tests** for the error branches (S-20).
5. **Fix FI-263** (Sentry DSN in EAS) so crashes are actually seen.
6. Keep FI-304/305/306/308/311 as already planned.

---

## 2. Store onboarding for a non-technical shop owner

Walked through the code step by step. I did not use a real phone.

| Step | What they see / what happens | What can go wrong | Confusing wording | Alone on a phone? |
|---|---|---|---|---|
| **1. Sign up** (`/apply`, `SignupPage.jsx` → `POST /api/store-onboarding/apply`) | Form: store name, owner name, email (required), phone and address (optional). Steps shown: Apply → Flash reviews → Set password. | **No shop location (lat/lng), no documents, no logo.** A duplicate email returns the same success message and the applicant never hears anything (deliberate, so nobody can tell whether an email has an account, but confusing). Paused when `signups` is off. | "You get an email either way": **false**, there is no rejection email (S-17). "That's when your store goes live and can start receiving orders": the store actually becomes visible at your approval, before any products exist. | Yes, short form. |
| **2. Documents / details** | **There is no step for this.** No document upload, no logo, banner or description, no location. | You must collect these outside the system. | n/a | n/a |
| **3. Your approval** (AdminJS `stores` → Approve) | One transaction: the store becomes active and approved, the owner is activated, and a 96-character one-time code is created (valid 7 days) and emailed after commit. | **Reject and Suspend never save the reason** (`adminPanel.js:2224`, `:2258` read `request.payload.reason`, but these actions run as a GET with no body, the same cause as FI-307) (S-11). **No email to a rejected applicant** (S-11). If the welcome email fails, the log line prints the owner's email (`storeOnboardingService.js:79`, S-12). Logo, banner, description, address and lat/lng can only be **typed in by you** in the generic edit form, as URLs and numbers (S-09). | n/a | n/a |
| **4. First login** (`/set-password`) | The email says to open the portal's set-password page and **paste the code**. Password needs at least 10 characters. | The code is 96 characters. Copying it from an email app into a browser on the same phone is error-prone (S-16). The code is deliberately not in the link, which is safer but harder. | "single-use setup code": fine. | **Hard.** Likely needs help. |
| **5. Add products** (`/inventory`, `InventoryPage.jsx`) | Name, Price (R), Category (free text), Brand, Description (2,000 chars), sizes XS/S/M/L/XL/One Size with starting stock each, up to 5 photos; edit, stock per size, coming-soon toggle with a confirm, Deactivate/Reactivate. Narrow-screen CSS fixes exist (`index.css`, 375 px and 320 px). | **Category is free text**, but the customer app's chips match exact words (`HomeScreen.js:14` `['All','Men','Women','Sports','Casual']`, `services/products.js:95` `product.category === chip`). "men", "Mens" or "T-shirts" only appear under "All" (S-15). | "Category" gives no hint of the allowed values. | Probably yes. Photo upload from the phone camera roll **I could not verify** on a real device. |
| **6. Bank details** | **Hidden** in the portal nav (`roleNav.js:21-30`): `GET /api/store-banking/banks` returns 502 on the test Paystack key. | Even when shown, it registers a Paystack **transfer recipient** (Flash pays out later), not a **subaccount** (split payments). It doesn't fit your rule (S-10, Part 5). | n/a | **Not possible.** |
| **7. First order** (`/orders`, `OrdersPage.jsx`) | Paid orders go to `pending_store_acceptance`. The store accepts or rejects, marks ready, then a driver is found. The portal checks for new orders every 20 s (60 s when the tab is hidden). | **No email or push to the store for a new order** (`emailService.js` has no store-order email; `notificationService` only notifies customers and drivers). The `cancel-store-acceptance-timeout` cron (`server.js:781`) auto-cancels and refunds after 15 minutes, checked every 15 minutes, so 15–30 minutes in practice. A shop owner without the portal open **loses the order** (S-05). The Render free plan sleeping (FI-070) can also delay this cron. The driver goes to Flash Closet's coordinates (FI-094). | n/a | Only if they keep the portal open all day. |

### Logo, banner and description: where set, where shown

- **Set:** only by an admin, in AdminJS `stores` edit, as text (`logo_url`, `banner_url`, `description`). There is no upload and no store-facing page (S-09).
- **Shown:**
  - Feed posts show the store name and `logo_url` (`feedController` `toCustomerPost`).
  - The public storefront API returns `name, logo_url, banner_url, description, address` (`GET /api/storefront`, `/:storeId`), but **no app screen calls it**. The banner and description are shown nowhere.

### Onboarding proposals (not built)
- Add a **Store profile** page in the portal (owner only) for logo and banner upload, description, address and a map pin or "use my location" for lat/lng. It would reuse the existing upload and image-check code.
- **New-order alert to the store:** an email to the owner and managers, plus a sound or notification in the open portal. Also show "You have 15 minutes to accept" on the order.
- Ask for the **shop location at sign-up**, or make it a required approval checklist item. Block approval if lat/lng is missing, since FI-094's fix needs it.
- Make the set-password **link carry the code** in the fragment (`#code=`), so it never reaches the server logs or `Referer`, and keep paste as a fallback. This needs a security decision.
- Send a **rejection email** and save the reason by giving Reject and Suspend the same form component as #150.
- Add a **category dropdown** in the portal using the app's chip values.
- Fix the sign-up wording (S-17).

---

## 3. How a store appears to customers today

| Screen | Store name / logo shown? | Evidence |
|---|---|---|
| Home | **No.** The store-filter chips only render when products carry more than one `storeId`, which they never do. If they did, the chip would show the raw store id (`HomeScreen.js:196` `{store === 'all' ? 'All Shops' : store}`). | `utils/productCatalog.js` `toPublicProduct` (line 58) sends no `store_id` or name; `FlashContext.js:298` sets `storeId: product.storeId \|\| null`, always null. |
| Product | **No** | same |
| Cart | **No** | same |
| Checkout | **No** | same |
| Orders / tracking | **No.** The driver sees "Store name, address" as the pickup text; the customer doesn't. | `Order.js:17` `pickupAddressFor` |
| Feed | **Yes:** store name and logo on each post | `toCustomerPost` |

- **Per-store page:** none in the app. The backend storefront API exists (public, 60 s cache), but `api.js` no longer has `getStores` and nothing calls it.
- **Shop ONE store only:** not possible today.

### Store isolation (backend, not UI): confirmed in code
- **Inventory** (`storeInventoryController.js`): list, create, edit, stock, photos and coming-soon all use `req.storeId` from the store token, with `WHERE id = $1 AND store_id = $2` (lines 150, 181, 371, 381, 430, 444, 477, 596, 616, 707, 718). `store_id` can't be set through an edit (line 644 comment and allow-list).
- **Orders** (`storeOrderController.js`): list `WHERE o.store_id = $1` (line 63); detail and actions compare `order.store_id` to `req.storeId` (lines 99, 141); analytics are scoped (lines 192–209).
- **Feed:** scoped as described in §1.1.
- **Auth:** `authenticateStore` re-checks on every request that the user is active, the store is active and approved, and the password hasn't changed since the token was issued.
- Tests: `storeInventoryController.test.js`, `storeProductVisibility.test.js`, `orderStoreAttribution.test.js`, plus the feed integration suites.
- I found **no** route where a store can read or change another store's products, orders or posts. Not tested live with two real store accounts in production: **I could not verify this.**

---

## 4. Multi-store cart (most important)

**Can a customer put items from 2–3 stores in one cart?** Yes, the app's cart has no store check, because it doesn't know the stores.

**Can they check out?** No.
- `Order.create` (`models/Order.js`, store derivation around line 236–350) locks each product row, collects each product's `store_id`, and if there is more than one, throws "Your basket contains items from more than one store. Please order from one store at a time." It is returned as HTTP 400.
- The whole transaction rolls back: no order is created and no stock is taken.
- The customer sees the message but **can't tell which items belong to which store** (S-04, S-06).

**If it were allowed, what would break, step by step:**

| Area | Today | Evidence |
|---|---|---|
| Order | One `orders.store_id`, one `pickup_address`, one `pickup_lat/lng` | `Order.js` insert ~line 390 |
| Store acceptance | One store accepts or rejects the whole order | `orderStateMachineService.js:20-53` |
| Driver | One pickup: the driver app shows one "Collect from" and navigates to one point | `flash-driver-app/app/driver/dashboard.js:428, 662, 836` |
| `order_stops` | The table exists (migration v9: `order_id, stop_number, store_name, pickup_address, lat/lng, items_json, status`), but **nothing reads or writes it**. It has `store_name` text, not a `store_id` | `migrate.js:1282-1289`; no other reference in `backend/src` or either app |
| Tracking | One pickup state (`driver_arrived_store` → `picked_up`) | state machine |
| Cancellations | One split per order: store share × item value; one `order_cancellation_store_shares` row with `order.store_id` | `orderController.js:491`; `cancellationPolicy.computeCancellationSplit` |
| Returns | One return per order, flat R100 fee ("single store" comment), `ret.store_id` from the order | `Return.js:17-21, 159, 211` |
| Refunds | One Paystack refund against Flash's one transaction | `refundService.js` |
| Commission | One rate resolved for `order.store_id`, stamped once at completion | `orderStateMachineService.js:274-281` |
| Payment | One Paystack transaction into Flash's balance, no split | `paystackService.initializePayment` |

The refusal is the right behaviour for now. It prevents money being attributed to the wrong store. But a real multi-store order needs a per-store part of the order. See §8.

---

## 5. Money for stores

### 5.1 Card payment today

```
Customer card ──► Paystack /transaction/initialize (amount = items + delivery)
                     │  no subaccount, no split_code anywhere in backend/src
                     ▼
              Flash's own Paystack balance
                     │
     ┌───────────────┼──────────────────────────────┐
     ▼               ▼                              ▼
 Store's items    Delivery fee                Refunds (refundService)
 NEVER PAID       driver share → DriverWallet  come out of the same
 (FI-093)         → transfer (payoutService)   Flash transaction
```

**Store money is never paid out.**
- `storeBankingController` (`GET /`, `GET /banks`, `POST`) creates a Paystack **transfer recipient**.
- `initiateTransfer` is only used for drivers (`payoutService`).
- `commissionService.js` says "No money moves here".
- Production-only tables `settlement_config`, `store_settlements` and `store_settlement_line_items` (plus `store_transfer_recipients`, `commission_rates`) belong to an earlier "Flash collects, then settles" design. They are unused, accepted orphans (`SCHEMA_BASELINE.md` §4, FI-065).

**Where this breaks your rule:**
1. **Card (S-01, Critical):** a partner store's item money sits in Flash's balance from payment onward. Nothing stops a customer buying an approved partner store's products today: `Inventory.js:44` and `Order.js` only require the store to be active and approved. The only real safeguard is that no partner store has been approved with live products. **I could not verify production's store list.**
2. **Cash (S-02, Critical):** `Payment.cashOnDelivery` sets `cash_to_collect = order.total`. The driver collects the store's item money in cash. The `/cash-on-delivery` route only checks the `cash_orders` switch, not the store. Split payments can't route cash, so this needs a decision: for example, **card-only for partner stores**. **I could not verify the production state of `cash_orders`.**
3. **Banking page (S-10):** it builds the "Flash pays later" path (transfer recipient), not a subaccount.
4. **Old design docs:** `PAYMENT_MODEL_AND_PORTAL_AUDIT.md`, `FINANCIAL_DOMAIN_SPECIFICATION.md` §3 (store settlement by bank transfer) and `PHASE2_STORE_PAYOUTS_PLAN.md` describe Flash collecting and settling. **They are superseded by the 2026-11-24 split-payment decision (FI-093)** and should be marked so. I have not edited them in this PR, to keep it to the audit doc, the blueprint note and the FIs.
5. **Drivers:** the driver's share also sits in Flash's balance until a transfer. Your rule says "other people's money". **Whether this covers drivers is your call;** I have not assumed either way.

### 5.2 Commission today
- `commissionService.resolveCommissionRate`: promotional rate, then store rate, then global rate, each with date windows (`commission_rates`).
- Stamped **once at completion** (`orderStateMachineService.js:274-281`) on the item subtotal, into `orders.store_commission`. Nothing deducts it from any payment, because no store is paid.
- With split payments, the natural place is Paystack's split. Each store's subaccount gets the item value minus commission, and Flash keeps the rest plus the delivery fee. That means the rate is fixed **at payment time**, not at completion. This is a design change to note.

### 5.3 Refunds and returns today
- Refunds come out of Flash's transaction (`refundService`).
- `store_commission` is **never** adjusted: it is only written at completion, and a return after completion leaves it as it was (S-13).
- The cancellation store share is recorded in `order_cancellation_store_shares` but never paid (FI-110).
- With a split transaction, **who is debited on a refund (Flash, the subaccount, or both pro rata)** is exactly the question you put to Paystack. **I could not verify this;** it blocks the split build (FI-093).

---

## 6. Delivery fee

### 6.1 Today (`Order.calculateDeliveryFee`, `Order.create`)
- **Distance** is measured from the pickup point (always `FLASH_STORE_LOCATION`, FI-094) to the drop-off.
  - Up to 5 km (`NEARBY_DELIVERY_RADIUS_KM`): **R90**.
  - Beyond 5 km: **R180**.
- **Flash's cut** = max(R10, 25% of fee). **Driver** = fee − cut.
  - R90 → driver R67.50, Flash R22.50.
  - R180 → driver R135, Flash R45.
- **Premium:** 25% off the delivery fee for the customer. Flash absorbs it; the driver's pay is unchanged.

### 6.2 Your rule: 2 stores = R200, 3 stores = R250

How this combines with distance is your decision. Driver pay is shown at today's 75%.

| Option | What it means | 2 stores (near / far) | 3 stores (near / far) | Driver pay | Notes |
|---|---|---|---|---|---|
| **A. Flat by store count** | Distance only matters for single-store orders | R200 / R200 | R250 / R250 | R150 / R187.50 | Simplest. A far 2-store trip pays the driver only R15 more than a far 1-store trip (R135), for an extra pickup. |
| **B. Store count + far surcharge** | R200/R250 if within 5 km; add the same +R90 as today if beyond | R200 / R290 | R250 / R340 | R150 / R217.50; R187.50 / R255 | Same shape as today's two tiers. Needs a rule for "beyond 5 km" with several stores. |
| **C. Store count + per-km over 5 km** | R200/R250, plus a rate per km beyond 5 km of the whole route | R200 + km×rate | R250 + km×rate | 75% of total | Fairest for long routes. Needs a rate from you and a route-distance calculation. |

**Questions under every option (all for you):**
1. How is distance measured with several stores? The whole route (store → store → customer), or the furthest store to the customer?
2. Does the driver keep 75% of the extra-store money, or get all of it (for example, all of the R110 above R90)?
3. Does the Premium 25% apply to the multi-store fee too? Flash pays that discount.
4. If one store rejects or cancels before pickup, does the fee drop back (R250 → R200 → single-store tier)?
5. What is the driver's compensation per store on a pre-pickup cancellation?

---

## 7. FI-094: current state and what it blocks

**State: open.**
- `orderController.createOrder` (lines ~155–157) passes `pickup_lat: FLASH_STORE_LOCATION.lat, pickup_lng: FLASH_STORE_LOCATION.lng` for every order.
- The pickup **text** is now correct: `Order.js:17` `pickupAddressFor(store)` uses the store's name and address, and ignores the app's value.
- So a partner-store order shows the driver the partner's address in words, but:
  - the **Navigate** button goes to Flash Closet (`dashboard.js:662` uses `pickup_lat/lng`);
  - **auto-match** picks the driver nearest to Flash Closet;
  - the **delivery fee** is measured from Flash Closet.
- `stores.lat`/`lng` exist but are only set by an admin typing numbers, and sign-up doesn't ask for them (S-09).

**Blocks:**
- any real partner-store order (wrong driver, wrong fee, driver sent to the wrong shop);
- every multi-store step in §8.

Partner products are already buyable once a store is approved with active products, including via the Feed's product links. So FI-094 needs to be fixed before the first partner store is approved for sales. The fix is about half a day, plus a rule for stores without lat/lng.

---

## 8. Multi-store: decision framework and plan

### 8.1 Which multi-store shape

| | (a) One order with per-store parts (**recommended**) | (b) Split into N separate orders | (c) Parent checkout with N child orders sharing one driver |
|---|---|---|---|
| Customer pays | One payment, one fee (R200/R250) | N payments or N fees | One payment |
| Driver | One trip, several pickups | N drivers / N trips | One trip, N orders |
| Fits your fee rule | Yes | No (N separate fees) | Yes |
| Code reuse | New "order part" layer; existing order flow stays for 1 store | Most reuse | Reuses child orders but needs a new driver "bundle" |
| Complexity | Medium–High | Low | High (two lifecycles to keep in step) |

I recommend (a) because your R200/R250 rule implies one trip. **Please confirm**, together with the partial-rejection policy in 8.3 step 7.

### 8.2 The 7 Architecture Decision Framework questions (for (a))

1. **What business problem does this solve?** Customers can buy from several shops in one delivery, at one fee (R200/R250), and each store sees, accepts and is paid for only its own items, without Flash ever holding store money.
2. **Why is this better than extending the current design?** It *is* an extension. Today's single-store order stays the normal case: an order with one part behaves exactly as now. The alternatives either break your fee rule (b) or run two lifecycles side by side (c).
3. **What trade-offs does it introduce?**
   - Order status becomes derived from the parts (for example, "waiting for driver" only when every store is ready). That adds state-machine rules.
   - Partial rejection needs a customer-facing policy.
   - The driver app needs a stops list.
   - Paystack needs a **multi-split** per transaction, and refund behaviour on splits is unconfirmed.
   - More tests, and more ways for a part's status to drift from the order's.
4. **How does it behave at two stores?** Two parts and two acceptances. The driver gets an ordered stop list (nearest store first, or fixed order). The payment is split across two subaccounts plus Flash. Each store's portal shows only its part, with the same `store_id = req.storeId` checks as today.
5. **How does it scale to thousands of stores?**
   - Parts are indexed by `(order_id)` and `(store_id, status)`, so each portal reads only its own rows, as today.
   - The cap is per basket (for example, at most 3 stores), not per platform.
   - Auto-match stays city-wide and proximity-based.
   - The real limit is Paystack: one subaccount per store and the per-split recipient limits. **I could not verify Paystack's current limits.**
6. **How hard would it be to migrate away later?** Moderate. The parts table is additive, and single-store orders keep working through it. Moving to (b) later would mean turning parts into orders. Payments already made with multi-splits can't be changed after the fact, only refunded.
7. **Easier or harder for future developers?** Slightly harder: one more table and status rule. It is clearer than today's implied "an order is a store" assumption spread through comments (S-19). Keeping the single-store path as "an order with one part" avoids two code paths.

### 8.3 Step-by-step plan (small PRs; every schema change is a standalone SQL file through PROD_MIGRATIONS steps A–E)

**Stage 0: needed before even ONE partner store sells (no multi-store yet)**

| # | PR | Schema | Rough effort | Gate |
|---|---|---|---|---|
| 0.1 | **FI-094:** pickup lat/lng from `stores`; refuse orders for stores without a location | none | 0.5–1 d | none |
| 0.2 | Partner stores **card-only** (refuse cash when the store isn't Flash Closet) | none | 0.5 d | **Your decision (S-02)** |
| 0.3 | Store **new-order email** + portal alert; show the 15-min deadline | none | 1 d | none |
| 0.4 | **Store profile page:** logo/banner upload, description, address, location pin | none | 2 d | none |
| 0.5 | **Paystack subaccount per store** (`stores.paystack_subaccount_code`), single split on initialize, commission at payment time; replace the banking page | v51 | 3–5 d | **Paystack answer on split refunds (FI-093)** |
| 0.6 | App shows the **store name/logo** on products (`toPublicProduct` adds `store {id, name, logo_url}`); Home chips by name; a simple **store page** using the existing storefront API | none | 2–3 d (backend + customer OTA) | none |
| 0.7 | App tests in CI + crash screen (S-07, S-08) | none | 0.5–1 d | Your approval (CI change) |
| 0.8 | Reject/suspend reason form + rejection email; email removed from the log; category dropdown; sign-up wording | none | 1 d | none |

**Stage 1: multi-store cart (after Stage 0)**

| # | PR | Schema | Rough effort | Gate |
|---|---|---|---|---|
| 1.1 | `order_store_parts` table (`order_id`, `store_id` FK, `stop_number`, item subtotal, status, pickup snapshot, `store_commission`, unique `(order_id, store_id)`), backfilled with one part per existing order. `order_stops` is left as is (not dropped). | v52 | 1 d + A–E | none |
| 1.2 | `Order.create` writes one part per order (still single store): no behaviour change | none | 1 d | none |
| 1.3 | Store portal and store APIs read and act on **parts** (list, accept/reject, ready, analytics, commission) | none | 2 d | none |
| 1.4 | Fee rule for 2/3 stores | none | 0.5 d | **Your decision (§6)** |
| 1.5 | State machine: order status derived from parts; per-store acceptance timeout; partial-rejection policy | none | 2–3 d | **Your decision: if one store rejects, cancel all or continue without its items?** |
| 1.6 | Driver app: stops list, per-stop "picked up", navigation per stop (JS only → driver OTA) | none | 3 d | none |
| 1.7 | Payments: **multi-split** across parts | none | 2–3 d | Paystack (as 0.5) |
| 1.8 | Cancellations, returns and refunds **per part**; commission reversal on refund (S-13) | maybe v53 | 2–3 d | Paystack refund answer |
| 1.9 | Customer app: cart grouped by store, checkout shows stores and fee, tracking shows stops | none | 2–3 d | none |
| 1.10 | Lift the "more than one store" refusal behind a new **fail-closed** switch `multi_store_cart`, with a 3-store cap | none | 0.5 d | Your go-live call |

**Total:** about 10–15 developer days for Stage 0 and 16–20 for Stage 1, so roughly 26–35 days. These are rough figures and exclude your review and EAS build time.

---

## 9. What I could not verify
- The production state of the `feed`, `cash_orders` and `signups` switches, and which stores are approved with active products.
- Paystack: refund behaviour on split and multi-split transactions; subaccount and split limits; whether `/banks` works on a live ZA key.
- Real-phone behaviour of the portal (sign-up, set-password paste, photo upload) and the customer app.
- Whether customer-app crashes reach Sentry (FI-263).
- Live cross-store access tests with two real store accounts in production (the code checks are confirmed; the live test was not run).
