'use strict';

/**
 * providerResponse.js -- FI-382.
 *
 * WHAT THIS IS FOR. Flash used to store Paystack's WHOLE refund and transfer
 * responses in `payment_refunds.provider_response` and
 * `payout_transactions.provider_response`. Probed against the real Paystack
 * TEST API on 2026-12-28, a refund payload (`GET /refund/:id`, which is exactly
 * what the reconciliation job stores) carries:
 *
 *     customer.first_name   customer.last_name   customer.email
 *     customer.phone        customer.international_format_phone
 *     customer.metadata     customer.customer_code   customer.risk_action
 *     refunded_by           initiated_by
 *     merchant_note         customer_note
 *
 * That is **Flash's own customer's name, email address and phone number** --
 * not, as FI-382 originally said, only a Paystack dashboard user's email. A
 * transfer response carries a `recipient` object with the driver's bank account
 * details. None of it is needed to run a refund or a payout, and none of it
 * belongs in a row that the admin panel renders.
 *
 * A WHITELIST, NEVER A BLACKLIST. Only the keys named below survive; anything
 * else is dropped, including keys that do not exist yet. A blacklist would leak
 * the next field Paystack adds, and the `refund.processed` webhook body has
 * never been verified against the real provider (it needs a public tunnel and a
 * dashboard change), so nothing here may assume a shape.
 *
 * THE SHAPE IS DELIBERATELY UNCHANGED. The envelope is kept and `data` is
 * whitelisted inside it, so an old row and a new row read the same way in the
 * admin panel -- and so the one-off cleanup of existing rows, which subtracts
 * keys from the nested shape, produces exactly what this produces.
 *
 * WHAT STILL READS THIS COLUMN, and why a whitelist cannot break it: every key
 * any code reads is one FLASH writes itself, never one of Paystack's --
 * `acceptedByPaystack` and `refundId` (paymentReconciliationJob's orphan
 * adoption, and Return.js) and `orphaned` (the orphan fail path). Those are
 * written by their own statements and are not touched here.
 */

// Paystack's own refund fields that are safe and worth keeping. Checked one by
// one against a real payload; none identifies a person.
//   transaction_reference  Flash's OWN reference, flash_<orderId>_<hex>
//   bank_reference         the BANK's reference for the refund -- what a
//                          customer quotes to their bank when chasing it
//                          (founder decision, 2026-12-28: keep)
//   deducted_amount /
//   fully_deducted         whether Paystack has taken it off a settlement yet
const REFUND_DATA_KEYS = Object.freeze([
  'id',
  'status',
  'amount',
  'currency',
  'domain',
  'deducted_amount',
  'fully_deducted',
  'refunded_at',
  'expected_at',
  'createdAt',
  'transaction_reference',
  'bank_reference',
  'refund_type',
  'refund_channel',
  'retriable',
]);

// Transfers (driver payouts, which are switched off in production). `reason` is
// kept because Flash sends it itself and it is the fixed string
// "Flash driver payout" -- never a name. `recipient` is reduced to its code:
// the object behind it is the driver's bank account.
const TRANSFER_DATA_KEYS = Object.freeze([
  'id',
  'status',
  'amount',
  'currency',
  'domain',
  'transfer_code',
  'reference',
  'reason',
  'transferred_at',
  'createdAt',
  'source',
]);

// The envelope Paystack's REST responses come in, plus the one a webhook body
// uses. `status` is a boolean on an API envelope and a string on a webhook's
// `data`; both are harmless, and keeping the envelope is what makes a new row
// read like an old one.
const ENVELOPE_KEYS = Object.freeze(['status', 'message', 'event']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

/**
 * `data.transaction` is a bare id in the REST responses but an OBJECT in a
 * webhook body (webhookController.extractRefundIds already handles both), and
 * that object carries the customer and the card authorization. Only the id is
 * ever useful, so only the id is kept.
 */
function transactionId(value) {
  if (value == null) return null;
  if (isObject(value)) return value.id != null ? value.id : null;
  return value;
}

function safeResponse(payload, dataKeys) {
  if (!isObject(payload)) return null;

  // Either an envelope with `data` inside it, or a bare data object (payoutService
  // stores `transferResult.data` directly). Both are handled rather than assumed.
  const hasEnvelope = isObject(payload.data);
  const data = hasEnvelope ? payload.data : payload;

  const safeData = pick(data, dataKeys);
  if (Object.prototype.hasOwnProperty.call(data, 'transaction')) {
    safeData.transaction = transactionId(data.transaction);
  }
  if (Object.prototype.hasOwnProperty.call(data, 'recipient')) {
    // Transfers: the code only, never the account behind it.
    const r = data.recipient;
    safeData.recipient = isObject(r) ? (r.recipient_code != null ? r.recipient_code : null) : r;
  }

  if (!hasEnvelope) return safeData;
  return { ...pick(payload, ENVELOPE_KEYS), data: safeData };
}

/** A Paystack refund response, or a refund.* webhook body, reduced to what Flash needs. */
function safeRefundResponse(payload) {
  return safeResponse(payload, REFUND_DATA_KEYS);
}

/** A Paystack transfer response, or its bare `data`, reduced to what Flash needs. */
function safeTransferResponse(payload) {
  return safeResponse(payload, TRANSFER_DATA_KEYS);
}

module.exports = {
  safeRefundResponse,
  safeTransferResponse,
  REFUND_DATA_KEYS,
  TRANSFER_DATA_KEYS,
  ENVELOPE_KEYS,
};
