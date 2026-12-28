import { useEffect, useState, useCallback } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// Partner stores Stage 0 PR 8: the owner reads the partner-store agreement and
// accepts it. Owner-only; the backend's /api/store-agreement refuses every
// other role with 403, so this screen and that router agree by construction.
//
// IT IS A PLACEHOLDER AND SAYS SO, IN THE UI. The banner text comes from the
// BACKEND (agreement.placeholderBanner), not from this file, so the screen
// cannot show a draft agreement without the warning: the warning travels with
// the text it warns about.
//
// A DRAFT ACCEPTANCE COUNTS FOR NOTHING. The founder's rule (2026-12-28): a
// draft version never satisfies the customer-visibility gate, not even inside
// the 30-day grace window. So this screen tells the owner plainly that ticking
// it does not make their shop live, rather than letting them think a step is
// done. `countsTowardsGoingLive` comes back from the accept call for exactly
// that reason.

export default function AgreementPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [ticked, setTicked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justAccepted, setJustAccepted] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const payload = await storeApi.getAgreement();
      setData(payload);
    } catch (err) {
      if (err.status === 403) setAccessDenied(true);
      else setError('We could not load the agreement. Please try again in a minute.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function handleAccept(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await storeApi.acceptAgreement();
      setJustAccepted(true);
      await load();
    } catch (err) {
      setError(err.message || 'We could not record your acceptance. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <PortalLayout><p>Loading the agreement…</p></PortalLayout>;

  if (accessDenied) {
    return (
      <PortalLayout>
        <h1>The partner agreement</h1>
        <p className="form-error">Only the store Owner can accept the agreement.</p>
      </PortalLayout>
    );
  }

  if (!data) {
    return (
      <PortalLayout>
        <h1>The partner agreement</h1>
        <p className="form-error">{error || 'We could not load the agreement.'}</p>
      </PortalLayout>
    );
  }

  const { agreement, acceptedCurrent, graceDaysRemaining } = data;

  return (
    <PortalLayout>
      <h1>The partner agreement</h1>

      {agreement.placeholderBanner && (
        <p
          className="form-error"
          style={{ maxWidth: 680, background: '#fef3c7', color: '#92400e', padding: 12, borderRadius: 6 }}
        >
          <strong>Draft — for testing only. </strong>
          {agreement.placeholderBanner}
        </p>
      )}

      {acceptedCurrent && (
        <p className="form-success" style={{ maxWidth: 680 }}>
          {justAccepted ? 'Thank you \u2014 your acceptance is recorded.' : 'You have accepted this version.'}
          {agreement.isDraft
            ? ' Because this is a draft, it does not count towards getting your shop live. '
              + 'We will ask you again when the real agreement is ready.'
            : ''}
        </p>
      )}

      {!agreement.isDraft && graceDaysRemaining > 0 && !acceptedCurrent && (
        <p className="form-error" style={{ maxWidth: 680 }}>
          There is a new version of this agreement. Please accept it within{' '}
          <strong>{graceDaysRemaining} day{graceDaysRemaining === 1 ? '' : 's'}</strong>, or your shop
          will be hidden from customers until you do.
        </p>
      )}

      {error && <p className="form-error" style={{ maxWidth: 680 }}>{error}</p>}

      <section style={{ maxWidth: 680, marginTop: 24 }}>
        <h2>{agreement.summaryTitle}</h2>
        <ol>
          {agreement.summary.map((line, i) => (
            <li key={i} style={{ marginBottom: 8 }}>{line}</li>
          ))}
        </ol>
      </section>

      <section style={{ maxWidth: 680, marginTop: 32 }}>
        <h2>The full agreement</h2>
        <div
          style={{
            maxHeight: 420, overflowY: 'auto', border: '1px solid #e5e7eb',
            borderRadius: 6, padding: 16, background: '#fff',
          }}
        >
          {agreement.clauses.map((clause) => (
            <div key={clause.number} style={{ marginBottom: 16 }}>
              <h3 style={{ fontSize: 15, margin: '0 0 4px' }}>
                {clause.number}. {clause.heading}
              </h3>
              <p style={{ margin: 0, color: '#374151' }}>{clause.body}</p>
              {clause.note && (
                <p style={{ margin: '4px 0 0', color: '#92400e', fontSize: 13 }}>{clause.note}</p>
              )}
            </div>
          ))}
        </div>
      </section>

      {!acceptedCurrent && (
        <form onSubmit={handleAccept} style={{ maxWidth: 680, marginTop: 24 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <input
              type="checkbox"
              checked={ticked}
              onChange={(e) => setTicked(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>
              I have read the agreement above and I accept it on behalf of my shop.
            </span>
          </label>
          <button type="submit" disabled={!ticked || saving} style={{ marginTop: 16 }}>
            {saving ? 'Saving…' : 'Accept'}
          </button>
          <p style={{ color: '#6b7280', fontSize: 13, marginTop: 8 }}>
            We record which version you accepted, when, and who accepted it. Nobody at Flash can
            accept it for you.
          </p>
        </form>
      )}
    </PortalLayout>
  );
}
