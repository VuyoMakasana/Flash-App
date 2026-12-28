# Flash partner-store agreement — **PLACEHOLDER, FOR LEGAL REVIEW**

**Written for:** the attorney who will draft the real agreement, and the founder who will brief them.

> # ⚠️ THIS IS NOT A LEGAL AGREEMENT
>
> **Nothing below is final or enforceable text.** It is a structural placeholder: a list of the clauses the product needs to exist, in the order a shop owner meets them, with **marked placeholder wording** so the screens, the versioning and the acceptance record can be built and tested before the real text is ready.
>
> **No clause here was written by a lawyer, and none should be published, shown to a shop owner outside testing, or relied on.** Every block marked `[PLACEHOLDER]` must be replaced by drafted text before any partner store is asked to accept it.
>
> **Clause 5 is the hard gate (FI-326).** With Paystack split payments, a refund on an already-settled split comes out of **Flash's** balance, and **every chargeback is debited from Flash**. Without a contractual right to recover that money from the store, Flash absorbs it with no remedy. **No partner store may be approved for sales until clause 5 exists in drafted, signed-off form.**

**Version for the build:** `draft-0` — acceptance is recorded against a version string, so the real first published version (`v1`, with a date) supersedes it and anyone who accepted `draft-0` is asked again. Test acceptances therefore cannot be mistaken for real ones.

---

## Part A — The plain summary (what the shop owner actually reads, on top)

This is the only part most owners will read, so it carries the obligations that actually bite. It must stay short, truthful and consistent with Part B — **if the drafted Part B changes, this changes with it.**

> **The short version**
>
> 1. **You're selling your own goods.** Flash shows them to customers and delivers them. You remain the seller.
> 2. **Flash keeps 10% of what your items sell for.** The customer pays the delivery fee separately; that isn't yours and isn't taken from you.
> 3. **Your money goes straight to your bank**, split at the moment the customer pays. Flash never holds it.
> 4. **If a customer gets their money back** — a refund, a return or a card dispute — **and Flash has already paid it out to you, you owe Flash that amount back.** We'll show you exactly what and why, and invoice you. *(This is the clause that matters most to us both: see clause 5.)*
> 5. **Accept or decline orders within 15 minutes.** Orders nobody answers are cancelled and the customer refunded.
> 6. **Sell only what you're allowed to sell** — your own, genuine, legal stock, described accurately.
> 7. **We can suspend or remove a shop**, and you can leave, with the reasons and notice in clause 9.
>
> `[PLACEHOLDER — the summary above must be checked against the drafted Part B and redrafted to match it. It is written to be honest about clause 5 rather than to be legally complete.]`

---

## Part B — The full agreement (placeholder skeleton)

### 1. Parties and what this covers
`[PLACEHOLDER]` **Flash Delivery (Pty) Ltd**, registration number **2026/765806/07** (supplied by the founder, 2026-12-27), the store's legal name and registration or ID number, and a statement that this agreement governs the store's use of the Flash marketplace and delivery service.
**For the lawyer:** the entity details above are the only part of this clause that is settled; everything else is still placeholder wording.

### 2. What each side does
`[PLACEHOLDER]` Flash lists the store's products, takes payment from the customer, provides the driver and the delivery, and provides the store portal. The store sets its own prices, holds and packs its own stock, accepts or declines orders, and hands the goods to the driver.
**Must be explicit:** **the store is the seller of its goods; Flash is not a reseller and does not take title.** Everything in clauses 5 and 7 depends on that.

### 3. Commission
`[PLACEHOLDER]` Flash's commission is **10%** of the value of the store's items in an order, excluding the delivery fee. It is deducted at the moment the customer pays, through the payment provider's split, not invoiced afterwards. Flash may change the rate on `[notice period]` written notice.
**For the lawyer:** the rate lives in a database table (`commission_rates`) and can be changed by Flash without a software release. The notice period is the real protection and needs a number.

### 4. How the store is paid
`[PLACEHOLDER]` The customer's payment is split by the payment provider (Paystack) at the time of payment. The store's share is settled by the provider directly to the bank account the store has registered. **Flash does not receive, hold or pay out the store's share.** Settlement timing is the provider's, not Flash's, and Flash does not guarantee it.
**Must be explicit:** Flash is not a payment service provider, holds no money on the store's behalf, and is not liable for the provider's settlement timing or failures. Only the owner may change the registered bank account, and Flash notifies the owner of every change.

### 5. Refunds, returns and chargebacks — **recovery (THE GATE, FI-326)**
`[PLACEHOLDER — the most important clause in this document. Nothing here is drafted text.]`

The facts the clause has to cover, from Paystack's written answers of 30 November and 10 December 2026:

- When a customer is refunded and **the provider still holds the store's share**, the refund is taken from that share. Nothing is owed.
- When a customer is refunded **after the store's share has already settled**, the refund comes out of **Flash's balance**.
- **A chargeback (a card dispute) is always debited from Flash**, whatever the settlement state.
- The provider does **not** refund its original transaction fee, so a full refund costs Flash that fee regardless.

What the clause must therefore establish:

1. **A right of recovery.** Where Flash has borne a refund, return or chargeback relating to the store's goods, the store owes Flash that amount.
2. **How much.** The item value refunded — `[and whether the provider's non-refunded transaction fee is included: founder/legal decision]`.
3. **How it is evidenced.** Flash records each event (order, amount, cause, provider reference) and shows it to the store. Flash's records stand as evidence unless the store disputes them within `[period]`.
4. **How it is collected.** By invoice, payable within `[period]`. **Flash does not deduct it from a later order's payment and does not debit the store's bank account** — the split goes to the store's own account and Flash has no access to it, by design.
5. **What happens if it isn't paid.** `[Suspension? Interest? Set-off against anything? Legal recovery? — founder/legal decision.]`
6. **Who bears a fraudulent chargeback** on goods the store did supply correctly. `[This is the genuinely contested case and needs a real answer.]`

**Product note:** Flash's side of this is built as a **record only** — a `store_refund_recoveries` row per event, never an automatic deduction (founder decision 8, 2026-12-27). The code can prove what is owed; only this clause can collect it.

### 6. Returns
`[PLACEHOLDER]` Customers may request a return within **48 hours** of delivery. A **R100 return fee is paid by the customer**. In Stage 0 the store bears no return delivery cost. The store's obligations on receiving returned goods, and the condition in which they must be accepted, need drafting.
**For the lawyer:** the 48-hour window and the R100 fee are implemented today (`services/returnPolicy.js`, `models/Return.js`) and the customer-facing terms already state them; this clause must not contradict them.

### 7. What the store may sell, and what it warrants
`[PLACEHOLDER]` The store warrants that it owns or is authorised to sell everything it lists; that nothing is counterfeit, stolen, unsafe or unlawful to sell in South Africa; that photos, sizes, prices and descriptions are accurate; and that stock levels in the portal are kept true.
**Should cover:** consumer-protection obligations that fall on the seller, and an indemnity to Flash for claims arising from the store's goods.

### 8. Orders and service levels
`[PLACEHOLDER]` The store accepts or declines each order within **15 minutes**, and marks it ready for collection within `[period]`. Orders not answered in time are cancelled automatically and the customer refunded in full.
**For the lawyer:** the 15-minute window and the automatic cancellation-and-refund are already implemented (`cancel-store-acceptance-timeout`); this clause describes existing behaviour, it does not create it.

### 9. Suspension, removal and leaving
`[PLACEHOLDER]` Grounds on which Flash may suspend or remove a shop (including unpaid recoveries under clause 5, counterfeit or unlawful goods, repeated unanswered orders, and fraud), whether notice is given, and what happens to orders already in flight. The store's own right to leave, and the notice required.
**Must state:** orders already accepted and paid for are still delivered. That is what the code does today — suspension deliberately does not touch live orders.

### 10. Personal information (POPIA)
`[PLACEHOLDER]` What customer information the store receives, what it may use it for, and that it may not keep or re-use it. What information Flash holds about the store and its owner.
**Checked in the code, because it matters here:** the store's **new-order email** carries no customer name, address or phone (FI-313, deliberately). The **portal** is different — `storeOrderController` returns `customer_name` and `customer_phone` on an order, and the Orders page displays the **name**. So a store does see customer names today. The clause must cover that rather than claim otherwise.
**Open:** Paystack has not answered on **ID-number retention and consent**, expected 8 January 2027. If account validation is ever turned on, that answer changes this clause.

### 11. Changes, versions and acceptance
`[PLACEHOLDER]` Flash may publish a new version; the store is asked to accept it; continued selling after `[period]` without acceptance means `[what?]`.
**Product note:** acceptance is recorded per version with the time, the store and the person who accepted, in `store_agreement_acceptances`. A new version does not silently apply — the store is asked again.

### 12. Liability, disputes and governing law
`[PLACEHOLDER]` Entirely for the lawyer. South African law; forum; limits of liability; what Flash is and is not responsible for (delivery, payment provider failures, the store's goods).

---

## What the founder must settle before drafting

1. ~~**Flash's registered entity name and registration number** (clause 1).~~ **Settled 2026-12-27:** Flash Delivery (Pty) Ltd, registration number 2026/765806/07. Now in clause 1.
2. **Whether the recovery amount includes the provider's non-refunded transaction fee** (clause 5.2).
3. **What happens when a recovery goes unpaid** (clause 5.5).
4. **Who bears a fraudulent chargeback on correctly-supplied goods** (clause 5.6) — the one genuinely contested case.
5. **Notice period for a commission change** (clause 3).
6. **How long a store has to mark an order ready** (clause 8) — the code has a 30-minute preparation timeout today, which is probably the answer.
7. **What happens if a store doesn't accept a new version** (clause 11).

## What the build needs from this document, and already has

- A **version string** to record acceptance against (`draft-0` now, `v1` when drafted).
- A **short Part A** to show on top of the agreement step.
- A **full Part B** to show below it, scrollable.
- One tick box, and nothing accepted on the store's behalf.

The screens in PR 8 are built against this placeholder so the flow, the versioning and the acceptance record can be tested. **PR 8 does not make any store's acceptance of `draft-0` meaningful, and the gate it adds is satisfied only by an acceptance of a NON-DRAFT version — so publishing `v1` correctly invalidates every `draft-0` acceptance and asks again.**

### Where the text lives now, and how to publish it (PR 8, built)

This document stays the source of truth for the WORDS. The backend serves them from **`backend/src/services/storeAgreementText.js`**, which carries this document's Part A and all twelve Part B clauses, because the backend deploys from `backend/` alone — `docs/` is not reliably on the server, and a missing file would mean showing an owner an empty agreement to accept.

**Publishing the real agreement is two edits:**

1. replace `backend/src/services/storeAgreementText.js` with the drafted text (and update this document);
2. in `backend/src/services/storeAgreement.js`, set `CURRENT` to `{ version: 'v1', draft: false, publishedAt: '<the date>' }` and move the old entry into `PREVIOUS`.

Nothing else anywhere changes. v54's `UNIQUE (store_id, version)` then makes the new version a new row, so no store inherits its old acceptance. A **30-day grace window** (one constant beside the version) keeps a store that accepted the previous **non-draft** version visible while owners catch up, and the portal shows a reminder throughout; `draft-0 → v1` gives no grace at all, because nobody was ever bound by a draft.

**Until step 2 happens, no partner store can be visible to customers and no test window can be opened (FI-326).** That is the intended behaviour, not a side effect.
