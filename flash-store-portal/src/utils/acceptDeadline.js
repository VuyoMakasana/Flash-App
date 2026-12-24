// FI-313 — the accept-by deadline shown on each pending order.
//
// The backend's cancel-store-acceptance-timeout cron cancels and refunds an
// order that has been pending_store_acceptance for more than 15 minutes,
// measured from orders.updated_at (NOT created_at -- an order paid later than
// it was placed, which is every scheduled_for_morning order, has a later
// updated_at and so a later deadline).
//
// THE WINDOW IS CONSERVATIVE ON PURPOSE (founder, 2026-12-23). That cron runs
// every 15 minutes against a 15-minute threshold, so an order really survives
// somewhere between 15 and 30 minutes depending on where it falls between runs.
// Showing 15 means the countdown can only ever under-promise: a store that
// acts on it is never caught out, where showing 30 would sometimes cancel an
// order the portal said still had time.
export const ACCEPT_WINDOW_MS = 15 * 60 * 1000;
// Below this the row turns urgent.
export const URGENT_MS = 5 * 60 * 1000;

// The absolute time is always right even if the viewer's clock is wrong, which
// is why it is shown alongside the relative one rather than instead of it.
export function formatAcceptByClock(deadline) {
  if (!(deadline instanceof Date) || Number.isNaN(deadline.getTime())) return null;
  const hours = String(deadline.getHours()).padStart(2, '0');
  const minutes = String(deadline.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

// Returns null when there is nothing honest to show -- no timestamp, or one
// that will not parse. The caller renders nothing rather than a guess.
export function acceptDeadlineState(updatedAt, now = Date.now()) {
  if (!updatedAt) return null;
  const started = new Date(updatedAt);
  if (Number.isNaN(started.getTime())) return null;

  const deadline = new Date(started.getTime() + ACCEPT_WINDOW_MS);
  const msLeft = deadline.getTime() - now;
  const clock = formatAcceptByClock(deadline);

  if (msLeft <= 0) {
    return { deadline, msLeft: 0, clock, overdue: true, urgent: true, label: 'Overdue' };
  }

  // Rounded UP, so "1 min left" never means "about to be nothing": a store
  // reading 0 while time remains would be told to give up too early.
  const minutesLeft = Math.ceil(msLeft / 60000);
  return {
    deadline,
    msLeft,
    clock,
    overdue: false,
    urgent: msLeft <= URGENT_MS,
    label: `${minutesLeft} min left`,
  };
}
