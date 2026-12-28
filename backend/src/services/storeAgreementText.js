'use strict';

/**
 * storeAgreementText.js -- partner stores Stage 0 PR 8.
 *
 * THE TEXT OF THE PARTNER-STORE AGREEMENT, AND NOTHING ELSE. The version
 * logic lives next door in storeAgreement.js, so that publishing the real
 * agreement is: replace this ONE file, and change two lines there
 * (`version` and `draft`).
 *
 * SOURCE OF TRUTH: docs/STORE_AGREEMENT_PLACEHOLDER.md. This is a copy of
 * that document's Part A and Part B, trimmed to what a shop owner reads --
 * the notes addressed to the attorney and to the founder are deliberately
 * left out, because they are instructions for drafting, not terms.
 * **If that document changes, this changes with it.**
 *
 * WHY IT IS NOT READ FROM THE DOCUMENT AT RUNTIME: the backend is deployed
 * from `backend/`, so `docs/` is not reliably on disk beside it. A missing
 * file would mean an owner is shown an empty agreement and asked to accept
 * it -- the one failure mode that must not exist here.
 *
 * IT IS A PLACEHOLDER, AND SAYS SO. No clause below was written by a lawyer.
 * `storeAgreement.CURRENT.draft` is true, and while it is true **no
 * acceptance of it satisfies the customer-visibility gate or admin sign-off**
 * (founder decision, 2026-12-28). The banner is part of the payload rather
 * than only the portal's styling, so an owner cannot be shown this text
 * without it.
 */

const PLACEHOLDER_BANNER = 'This is a draft for testing only. It is not a legal '
  + 'agreement, nothing in it is final or enforceable, and accepting it does not '
  + 'bind you or Flash to anything. The real agreement will replace it and you '
  + 'will be asked to read and accept that one.';

// Part A -- the plain summary, which is the only part most owners read. It
// carries the obligations that actually bite, clause 5 above all.
const SUMMARY_TITLE = 'The short version';
const SUMMARY = Object.freeze([
  "You're selling your own goods. Flash shows them to customers and delivers them. You remain the seller.",
  'Flash keeps 10% of what your items sell for. The customer pays the delivery fee separately; that '
    + "isn't yours and isn't taken from you.",
  'Your money goes straight to your bank, split at the moment the customer pays. Flash never holds it.',
  'If a customer gets their money back \u2014 a refund, a return or a card dispute \u2014 and Flash has '
    + 'already paid it out to you, you owe Flash that amount back. We\u2019ll show you exactly what and '
    + 'why, and invoice you. (This is the clause that matters most to us both: see clause 5.)',
  'Accept or decline orders within 15 minutes. Orders nobody answers are cancelled and the customer refunded.',
  'Sell only what you\u2019re allowed to sell \u2014 your own, genuine, legal stock, described accurately.',
  'We can suspend or remove a shop, and you can leave, with the reasons and notice in clause 9.',
]);

// Part B -- the full agreement. A skeleton: each clause states what it will
// cover, and is marked as placeholder wording.
const CLAUSES = Object.freeze([
  {
    number: 1,
    heading: 'Parties and what this covers',
    body: 'Flash Delivery (Pty) Ltd, registration number 2026/765806/07, and your store \u2014 its legal '
      + 'name and registration or ID number. This agreement governs your use of the Flash marketplace '
      + 'and delivery service.',
  },
  {
    number: 2,
    heading: 'What each side does',
    body: 'Flash lists your items, takes the customer\u2019s payment, and delivers. You keep your stock '
      + 'and prices accurate, and prepare orders you accept.',
  },
  {
    number: 3,
    heading: 'Commission',
    body: 'Flash keeps 10% of the value of your items in an order. The delivery fee is the customer\u2019s '
      + 'and is not taken from you. Notice before any change to this rate.',
  },
  {
    number: 4,
    heading: 'How the store is paid',
    body: 'Your share of each card payment is split to your own bank account by the payment provider at '
      + 'the moment the customer pays. Flash never receives or holds it. Settlement timing is the '
      + 'provider\u2019s, usually the next working day.',
  },
  {
    number: 5,
    heading: 'Refunds, returns and chargebacks \u2014 recovery',
    body: 'Where a customer is refunded, returns goods, or their bank reverses a payment, and your share '
      + 'has already been paid to you, that amount is owed back to Flash. Flash will show you the order, '
      + 'the amount and the reason, and invoice you. Flash does not take it out of your other sales.',
    note: 'This is the clause the whole arrangement rests on, and the one still being drafted.',
  },
  {
    number: 6,
    heading: 'Returns',
    body: 'How a customer returns an item, what you get back, and who pays for the trip.',
  },
  {
    number: 7,
    heading: 'What the store may sell, and what it warrants',
    body: 'Your own, genuine, legal stock, described accurately, and that you are entitled to sell it.',
  },
  {
    number: 8,
    heading: 'Orders and service levels',
    body: 'Accept or decline within 15 minutes. How long you have to mark an order ready. What happens '
      + 'when an order is missed.',
  },
  {
    number: 9,
    heading: 'Suspension, removal and leaving',
    body: 'When Flash may suspend or remove a shop, and how either side ends this agreement.',
  },
  {
    number: 10,
    heading: 'Personal information (POPIA)',
    body: 'What each side may do with the other\u2019s information, and with a customer\u2019s.',
  },
  {
    number: 11,
    heading: 'Changes, versions and acceptance',
    body: 'Flash may publish a new version and will ask you to accept it. A new version does not apply '
      + 'silently: your acceptance is recorded against the version, the date and the person who accepted it.',
  },
  {
    number: 12,
    heading: 'Liability, disputes and governing law',
    body: 'South African law. Where disputes are heard, and what each side is and is not responsible for.',
  },
]);

module.exports = Object.freeze({
  PLACEHOLDER_BANNER,
  SUMMARY_TITLE,
  SUMMARY,
  CLAUSES,
});
