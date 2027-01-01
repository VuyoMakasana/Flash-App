'use strict';

// Money and dates in the words a person reads in a Flash email.
//
// The names of days and months are written out here rather than asked of
// Intl: a Node build without full ICU answers in the wrong locale or throws,
// and a date KEY ('YYYY-MM-DD', already a South African calendar date) has no
// time zone left to convert. Read with UTC getters for the same reason
// utils/sastWindow.js does -- the server's own zone must not be able to move
// it by a day.

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

// R4 820.00: a space between thousands reads better on a phone than 4820.00
// and survives plain text. Never a currency symbol other than R. Moved here
// from eveningDigestService (Stage 0 PR 14) so the shop email and the digest
// cannot print the same amount two ways.
function formatRand(amount) {
  const value = Number(amount || 0);
  const [whole, cents] = value.toFixed(2).split('.');
  return `R${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}.${cents}`;
}

/** 0.1 -> '10%', 0.125 -> '12.5%'. The same rounding the portal uses. */
function formatPercent(rate) {
  return `${Math.round(Number(rate) * 1000) / 10}%`;
}

function parts(dateKey) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`format: not a date key: ${dateKey}`);
  return { weekday: DAYS[d.getUTCDay()], day: d.getUTCDate(), month: MONTHS[d.getUTCMonth()] };
}

/** '2027-01-02' -> '2 January' */
function formatDay(dateKey) {
  const { day, month } = parts(dateKey);
  return `${day} ${month}`;
}

/** '2027-01-03' -> 'Sunday 3 January' */
function formatLongDay(dateKey) {
  return `${parts(dateKey).weekday} ${formatDay(dateKey)}`;
}

/** '7–13 December', or '28 December – 3 January' when the month changes. */
function formatDayRange(fromKey, toKey) {
  const from = parts(fromKey);
  const to = parts(toKey);
  return from.month === to.month
    ? `${from.day}\u2013${to.day} ${to.month}`
    : `${formatDay(fromKey)} \u2013 ${formatDay(toKey)}`;
}

module.exports = { formatRand, formatPercent, formatDay, formatLongDay, formatDayRange };
