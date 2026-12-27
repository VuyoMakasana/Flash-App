import { useEffect, useState, useCallback } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// Partner stores Stage 0 PR 6 (FI-321 journey step 3): "Get paid".
//
// Owner-only, and the whole backend router is behind the partner_stores
// switch, so this screen is unreachable in production today -- PortalLayout
// does not even list it until the backend says the switch is on. If someone
// reaches the URL anyway, every call answers 503 FEATURE_OFF and the page
// says so plainly instead of showing a form that cannot work.
//
// WHY THE WARNINGS ARE BLUNT. South Africa has no account-name resolution at
// Paystack (/bank/resolve supports NGN, USD, GHS and KES only, proven against
// the real API), and the only ZA option is a paid call the founder declined
// for Stage 0. So nothing can check that this account belongs to this shop. A
// mistyped digit sends a shop's money to a stranger and Flash cannot get it
// back. The password step, the read-back warning and the confirmation email
// are the whole of the protection, which is why the wording does not soften
// any of it.
//
// The account number and the password are sent once and never come back: the
// backend keeps only the last four digits.

const PROVIDER_LIST_FAILED = 'We could not load the bank list. Please try again in a minute.';

export default function PayoutPage() {
  const [payout, setPayout] = useState(null);
  const [banks, setBanks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [featureOff, setFeatureOff] = useState(false);

  const [editing, setEditing] = useState(false);
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountName, setAccountName] = useState('');
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const { payout: row } = await storeApi.getPayout();
      setPayout(row || null);
      setEditing(!row);
    } catch (err) {
      if (err.code === 'FEATURE_OFF') {
        setFeatureOff(true);
      } else if (err.status === 403) {
        setAccessDenied(true);
      } else {
        setError('We could not load your bank details.');
      }
      setLoading(false);
      return;
    }
    // The dropdown is only needed for the form, and a failed bank list must
    // not hide an account that is already on file.
    try {
      const { banks: list } = await storeApi.getPayoutBanks();
      setBanks(list || []);
    } catch (err) {
      setBanks([]);
      setError(PROVIDER_LIST_FAILED);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      const { payout: row, message } = await storeApi.setPayout({
        account_number: accountNumber.trim(),
        bank_code: bankCode,
        account_name: accountName.trim(),
        password,
      });
      setPayout(row);
      setSaved(message || 'Saved.');
      setEditing(false);
      // Nothing typed here is kept in the browser either.
      setAccountNumber('');
      setAccountName('');
      setBankCode('');
    } catch (err) {
      setError(err.message || 'Could not save your bank details. Please try again.');
    } finally {
      setPassword('');
      setSaving(false);
    }
  }

  if (loading) return <PortalLayout><p>Loading your bank details…</p></PortalLayout>;

  if (featureOff) {
    return (
      <PortalLayout>
        <h1>Get paid</h1>
        <p>This isn&apos;t available yet. Flash will let you know when you can set up your bank account.</p>
      </PortalLayout>
    );
  }

  if (accessDenied) {
    return (
      <PortalLayout>
        <h1>Get paid</h1>
        <p className="form-error">Only the store Owner can change where your money goes.</p>
      </PortalLayout>
    );
  }

  const canSubmit = bankCode && /^[0-9]{6,20}$/.test(accountNumber.trim())
    && accountName.trim().length >= 2 && password.length > 0;

  return (
    <PortalLayout>
      <h1>Get paid</h1>
      <p style={{ maxWidth: 560, color: '#374151' }}>
        Customers pay by card in the Flash app. Your share of every order is paid{' '}
        <strong>straight into your own bank account</strong> by Paystack, our payment provider.
        Flash never holds your money.
      </p>

      {payout && !editing && (
        <section style={{ maxWidth: 560, marginTop: 24 }}>
          <p style={{ marginBottom: 4 }}>
            Your share is paid into <strong>{payout.bank_name || 'your bank'} ••••{payout.account_last4}</strong>,
            in the name <strong>{payout.account_name}</strong>.
          </p>
          {saved && <p className="form-success">{saved}</p>}
          <button type="button" className="btn-secondary" onClick={() => { setEditing(true); setSaved(null); }}>
            Change my bank account
          </button>
        </section>
      )}

      {editing && (
        <form onSubmit={handleSave} style={{ maxWidth: 560, marginTop: 24 }}>
          <div style={{ marginBottom: 14 }}>
            <label htmlFor="payout-bank" style={{ display: 'block', fontWeight: 600, marginBottom: 2 }}>
              Your bank
            </label>
            <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>Choose your bank.</p>
            <select
              id="payout-bank"
              value={bankCode}
              onChange={(e) => setBankCode(e.target.value)}
              style={{ width: '100%', padding: 8 }}
            >
              <option value="">Choose your bank…</option>
              {banks.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)}
            </select>
          </div>

          <div style={{ marginBottom: 14 }}>
            <label htmlFor="payout-number" style={{ display: 'block', fontWeight: 600, marginBottom: 2 }}>
              Account number
            </label>
            <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>Digits only, no spaces.</p>
            <input
              id="payout-number"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={accountNumber}
              maxLength={20}
              onChange={(e) => setAccountNumber(e.target.value)}
              style={{ width: '100%', padding: 8 }}
            />
          </div>

          <div style={{ marginBottom: 14 }}>
            <label htmlFor="payout-name" style={{ display: 'block', fontWeight: 600, marginBottom: 2 }}>
              Name on the account
            </label>
            <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>Exactly as your bank has it.</p>
            <input
              id="payout-name"
              type="text"
              autoComplete="off"
              value={accountName}
              maxLength={200}
              onChange={(e) => setAccountName(e.target.value)}
              style={{ width: '100%', padding: 8 }}
            />
          </div>

          <div style={{ marginBottom: 14 }}>
            <label htmlFor="payout-password" style={{ display: 'block', fontWeight: 600, marginBottom: 2 }}>
              Your password
            </label>
            <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>
              We ask for this so nobody else can change where your money goes.
            </p>
            <input
              id="payout-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{ width: '100%', padding: 8 }}
            />
          </div>

          <p className="form-error" style={{ marginBottom: 14 }}>
            <strong>Check the number carefully.</strong> We cannot check it against your bank, so
            please read it back once more. If it is wrong, your money could go to someone
            else&apos;s account and Flash cannot get it back.
          </p>

          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <button type="submit" disabled={!canSubmit || saving}>
              {saving ? 'Saving…' : 'Save my bank account'}
            </button>
            {payout && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => { setEditing(false); setError(null); setPassword(''); }}
                disabled={saving}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {error && <p className="form-error" style={{ maxWidth: 560, marginTop: 14 }}>{error}</p>}
    </PortalLayout>
  );
}
