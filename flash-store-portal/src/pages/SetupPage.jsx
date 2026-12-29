import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';
import { setupLinkFor } from '../utils/setupLinks';

// Partner stores Stage 0 PR 11 -- "Getting started": the five steps, in plain
// words, with a link to the screen that does each one.
//
// IT DECIDES NOTHING. The steps, their labels, their hints, which are done,
// what is missing and WHICH STATE the shop is in all come from
// GET /api/store-agreement/status. That endpoint computes the state from the
// five gates AND the `partner_stores` switch, in one place on the server, so
// this screen cannot tell an owner their shop is live while no customer can
// see it. The only thing decided here is which of the portal's own screens a
// step points at (utils/setupLinks.js).
//
// A MISSING `state` IS NEVER READ AS LIVE. If this build is ever served
// against a backend that predates the field, the page falls back to
// 'not_yet' -- honest, and the links still work. That is what makes the deploy
// order safe in either direction.
//
// Owner-only, like /shop and /agreement: the backend refuses every other role
// with 403, so this screen and that router agree by construction.

// Every sentence this screen adds, in one place, exported so the tests assert
// the real wording rather than a copy of it. The founder approved each of
// these on 2026-12-29.
export const STATUS_LINES = Object.freeze({
  live: 'Your shop is live. Customers can see it and order from it.',
  waiting_for_flash: 'Everything on your side is done. Flash hasn\u2019t opened partner shops to '
    + 'customers yet \u2014 we\u2019ll email you the day it goes live.',
  not_yet: 'Your shop isn\u2019t visible to customers yet. Finish the steps below and we\u2019ll do '
    + 'the last one with you.',
  exempt: 'This is Flash\u2019s own shop, so the partner checklist doesn\u2019t apply to it.',
});

export const HIDDEN_PREFIX = 'Your shop is hidden from customers because: ';
export const HIDDEN_SUFFIX = 'Fix the steps marked below and it goes back up on its own.';

export const TEST_ORDER_NOTE = 'This last one is ours to do. We\u2019ll place one real order from '
  + 'your shop, check the money reaches your bank, and tick it off. You don\u2019t need to do anything.';

export const PAYOUT_LAUNCH_NOTE = 'Payouts open when Flash turns on partner shops. There\u2019s '
  + 'nothing to do here yet \u2014 we\u2019ll email you when you can add your bank account.';

export const PAGE_TITLE = 'Getting your shop live';
export const LOAD_ERROR = 'We could not load your shop status. Please try again in a minute.';
export const ACCESS_DENIED = 'Only the store Owner can see this checklist.';

// Anything unknown, absent, or from a backend that predates the field.
const DEFAULT_STATE = 'not_yet';
const KNOWN_STATES = ['live', 'waiting_for_flash', 'not_yet', 'hidden', 'exempt'];

export function statusLineFor(state, missing) {
  if (state === 'hidden') {
    const reasons = (missing || []).join(', ');
    return `${HIDDEN_PREFIX}${reasons}. ${HIDDEN_SUFFIX}`;
  }
  return STATUS_LINES[state] || STATUS_LINES[DEFAULT_STATE];
}

export default function SetupPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await storeApi.getShopStatus());
    } catch (err) {
      if (err.status === 403) setAccessDenied(true);
      else setError(LOAD_ERROR);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading) {
    return <PortalLayout><p>Loading your shop status{'\u2026'}</p></PortalLayout>;
  }

  if (accessDenied) {
    return (
      <PortalLayout>
        <h1>{PAGE_TITLE}</h1>
        <p className="form-error">{ACCESS_DENIED}</p>
      </PortalLayout>
    );
  }

  if (!data) {
    return (
      <PortalLayout>
        <h1>{PAGE_TITLE}</h1>
        <p className="form-error">{error || LOAD_ERROR}</p>
      </PortalLayout>
    );
  }

  const state = KNOWN_STATES.includes(data.state) ? data.state : DEFAULT_STATE;
  const partnerStoresOn = data.partnerStoresOn === true;
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const done = steps.filter((s) => s.done).length;

  // Deliberately not .form-error / .form-success: those are 13px helper text,
  // and this line is the answer the owner came for.
  const statusStyle = {
    live: { background: '#dcfce7', color: '#166534' },
    hidden: { background: '#fee2e2', color: '#991b1b' },
    exempt: { background: '#f3f4f6', color: '#374151' },
  }[state] || { background: '#fef3c7', color: '#92400e' };

  return (
    <PortalLayout>
      <h1>{PAGE_TITLE}</h1>

      <p
        data-testid="shop-state"
        data-state={state}
        role="status"
        style={{
          maxWidth: 680, padding: 12, borderRadius: 6, fontSize: 15,
          margin: '0 0 8px', ...statusStyle,
        }}
      >
        {statusLineFor(state, data.missing)}
      </p>

      {state !== 'exempt' && (
        <p style={{ color: '#6b7280', fontSize: 14, maxWidth: 680 }}>
          {done} of {steps.length} done.
        </p>
      )}

      <ol style={{ maxWidth: 680, listStyle: 'none', padding: 0, marginTop: 16 }}>
        {steps.map((step) => {
          const to = setupLinkFor(step.key, { partnerStoresOn });
          const payoutWaiting = step.key === 'payout' && !partnerStoresOn;
          return (
            <li
              key={step.key}
              data-testid={`setup-step-${step.key}`}
              style={{
                border: '1px solid #e5e7eb', borderRadius: 6, padding: 12,
                marginBottom: 10, background: '#fff', display: 'flex', gap: 12,
              }}
            >
              <span aria-hidden="true" style={{ fontSize: 18, lineHeight: '24px' }}>
                {step.done ? '\u2713' : '\u25CB'}
              </span>
              <span style={{ flex: 1 }}>
                <strong>{step.label}</strong>
                {/* Said in words, not only as a tick: the portal has no
                    screen-reader-only class, and an owner reading quickly
                    benefits from it being written out anyway. */}
                <span style={{ color: step.done ? '#27ae60' : '#92400e', fontSize: 13, marginLeft: 8 }}>
                  {step.done ? 'Done' : 'Still to do'}
                </span>
                {step.hint && (
                  <span style={{ display: 'block', color: '#6b7280', fontSize: 13, marginTop: 2 }}>
                    {step.hint}
                  </span>
                )}
                {/* Gate 5 in full: the owner is told plainly that Flash does
                    this one, so an untickable item never reads as neglect. */}
                {step.key === 'test_order' && (
                  <span style={{ display: 'block', color: '#374151', fontSize: 13, marginTop: 6 }}>
                    {TEST_ORDER_NOTE}
                  </span>
                )}
                {/* The founder's instruction: the "Get paid" step shows that
                    payouts open at launch, never an error. */}
                {payoutWaiting && (
                  <span style={{ display: 'block', color: '#92400e', fontSize: 13, marginTop: 6 }}>
                    {PAYOUT_LAUNCH_NOTE}
                  </span>
                )}
              </span>
              {to && (
                <Link to={to} aria-label={`Open ${step.label}`} style={{ alignSelf: 'center' }}>
                  Open
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </PortalLayout>
  );
}
