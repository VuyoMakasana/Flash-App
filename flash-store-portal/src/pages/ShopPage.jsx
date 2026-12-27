import { useEffect, useState, useCallback, useRef } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// Partner stores Stage 0 PR 5 (FI-321) — the store journey's steps 1 and 2
// (docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md §4): where the shop is,
// and how it looks to customers. Owner-only; /api/store-profile answers 403
// for every other role, so a 403 here is a real access-denied state.
//
// WHY THERE IS NO MAP TO DRAG. The portal has no map library and this PR adds
// no dependency (founder, 2026-12-27), so the pin comes from the browser's own
// location: the owner stands in their shop and taps one button, which is both
// easier than dragging a pin and usually more accurate. To SEE the pin on a
// real map there is a plain link to Google Maps -- no API key, no script, no
// tiles, and this portal itself fetches nothing from Google. A drag-a-pin map
// is recorded as its own decision (FI-373).
//
// The owner's browser is not a boundary: every rule below (valid coordinates,
// the 100 m accuracy limit, the service area, and Flash's own shop being
// locked) is enforced again by the backend.

const DESCRIPTION_MAX = 500;

// Anything rounder than this is a neighbourhood, not a building, and the
// driver has to find the door. The backend refuses it too.
const MAX_ACCURACY_M = 100;

// Metres for a close fix, kilometres once it is hopeless -- the number is
// there to tell the owner whether to trust it, so it is written the way a
// person reads it.
function readableAccuracy(metres) {
  if (!Number.isFinite(metres)) return null;
  if (metres >= 1000) return `${(metres / 1000).toFixed(1)} km`;
  return `${Math.round(metres)} m`;
}

// A plain link. Nothing is loaded from Google by this portal.
function mapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${encodeURIComponent(`${lat},${lng}`)}`;
}

function MapsLink({ lat, lng, children = 'Check on Google Maps' }) {
  return (
    <a href={mapsUrl(lat, lng)} target="_blank" rel="noopener noreferrer">{children}</a>
  );
}

export default function ShopPage() {
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);

  // Step 1
  const [address, setAddress] = useState('');
  const [savingAddress, setSavingAddress] = useState(false);
  const [addressSaved, setAddressSaved] = useState(false);
  const [locating, setLocating] = useState(false);
  const [pinError, setPinError] = useState(null);
  const [candidate, setCandidate] = useState(null); // { lat, lng, accuracy }
  const [savingPin, setSavingPin] = useState(false);
  const [pinSaved, setPinSaved] = useState(false);

  // Step 2
  const [description, setDescription] = useState('');
  const [savingLook, setSavingLook] = useState(false);
  const [lookSaved, setLookSaved] = useState(false);
  const [uploading, setUploading] = useState(null); // 'logo' | 'cover'
  const [uploadError, setUploadError] = useState(null);
  const logoInput = useRef(null);
  const coverInput = useRef(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const { profile: row } = await storeApi.getShopProfile();
      setProfile(row);
      setAddress(row.address || '');
      setDescription(row.description || '');
    } catch (err) {
      if (err.status === 403) {
        setAccessDenied(true);
        setError('Only the store Owner can change your shop details.');
      } else {
        setError('Failed to load your shop details.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function handleSaveAddress(e) {
    e.preventDefault();
    setSavingAddress(true);
    setAddressSaved(false);
    setError(null);
    try {
      const { profile: row } = await storeApi.updateShopProfile({ address: address.trim() });
      setProfile(row);
      setAddressSaved(true);
    } catch (err) {
      setError(err.message || 'Failed to save your shop address.');
    } finally {
      setSavingAddress(false);
    }
  }

  function handleUseMyLocation() {
    setPinError(null);
    setCandidate(null);
    setPinSaved(false);
    if (!navigator.geolocation) {
      setPinError("This browser can't find your location. Please contact Flash support and we'll set your pin for you.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        const { latitude, longitude, accuracy } = position.coords;
        if (Number.isFinite(accuracy) && accuracy > MAX_ACCURACY_M) {
          setPinError(
            `That location is only accurate to about ${readableAccuracy(accuracy)}, which is too rough for a driver to find you. Try again from inside your shop, with Wi-Fi or mobile data on.`,
          );
          return;
        }
        setCandidate({ lat: latitude, lng: longitude, accuracy });
      },
      (err) => {
        setLocating(false);
        // 1 = permission denied; 2 = position unavailable; 3 = timeout.
        setPinError(err && err.code === 1
          ? "Your browser blocked location access. Allow it in your browser settings and tap the button again, or contact Flash support and we'll set your pin for you."
          : "We couldn't get your location. Check that location is switched on, then try again.");
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    );
  }

  async function handleConfirmPin() {
    if (!candidate) return;
    setSavingPin(true);
    setPinError(null);
    try {
      const { profile: row } = await storeApi.setShopLocation({
        lat: candidate.lat,
        lng: candidate.lng,
        accuracy_m: Number.isFinite(candidate.accuracy) ? Math.round(candidate.accuracy) : undefined,
      });
      setProfile(row);
      setCandidate(null);
      setPinSaved(true);
    } catch (err) {
      // The backend's messages are written for the owner, so they are shown
      // as they are -- including the service-area and pin-locked wording.
      setPinError(err.code === 'OUTSIDE_SERVICE_AREA'
        ? `${err.message} If your shop really is in Nelson Mandela Bay, please contact Flash support.`
        : (err.message || 'Failed to save your shop location.'));
    } finally {
      setSavingPin(false);
    }
  }

  async function handleSaveDescription(e) {
    e.preventDefault();
    setSavingLook(true);
    setLookSaved(false);
    setError(null);
    try {
      const { profile: row } = await storeApi.updateShopProfile({ description: description.trim() });
      setProfile(row);
      setLookSaved(true);
    } catch (err) {
      setError(err.message || 'Failed to save your shop details.');
    } finally {
      setSavingLook(false);
    }
  }

  async function handlePickImage(kind, file) {
    if (!file) return;
    setUploading(kind);
    setUploadError(null);
    try {
      const formData = new FormData();
      formData.append('image', file);
      const { profile: row } = kind === 'logo'
        ? await storeApi.updateShopLogo(formData)
        : await storeApi.updateShopCover(formData);
      setProfile(row);
    } catch (err) {
      setUploadError(err.message || 'The photo could not be saved. Please try again.');
    } finally {
      setUploading(null);
      // So choosing the same file again still fires a change event.
      if (kind === 'logo' && logoInput.current) logoInput.current.value = '';
      if (kind === 'cover' && coverInput.current) coverInput.current.value = '';
    }
  }

  if (loading) {
    return <PortalLayout><p>Loading your shop…</p></PortalLayout>;
  }

  if (accessDenied) {
    return (
      <PortalLayout>
        <h1>My shop</h1>
        <p className="form-error">{error}</p>
      </PortalLayout>
    );
  }

  if (!profile) {
    return (
      <PortalLayout>
        <h1>My shop</h1>
        <p className="form-error">{error || 'Failed to load your shop details.'}</p>
      </PortalLayout>
    );
  }

  const locked = profile.is_flash_owned === true;
  const hasPin = profile.location_set === true;

  return (
    <PortalLayout>
      <h1>My shop</h1>

      {/* ── Step 1: where the shop is ─────────────────────────────────── */}
      <section style={{ maxWidth: 560, marginBottom: 40 }}>
        <h2 style={{ fontSize: 18, marginBottom: 4 }}>Where is your shop?</h2>
        <p style={{ color: '#6b7280', fontSize: 14, marginTop: 0 }}>
          Drivers come here to collect your orders. Please set this from inside your shop, so the pin
          lands on the right building.
        </p>

        <form onSubmit={handleSaveAddress} style={{ marginBottom: 20 }}>
          <label htmlFor="shop-address" style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>
            Shop address
          </label>
          <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>
            Street, suburb and postal code.
          </p>
          <input
            id="shop-address"
            type="text"
            value={address}
            maxLength={500}
            onChange={(e) => { setAddress(e.target.value); setAddressSaved(false); }}
            placeholder="12B Mkele Street, Kwazakhele, 6205"
            style={{ width: '100%', padding: 8 }}
          />
          <div style={{ marginTop: 8, display: 'flex', gap: 12, alignItems: 'center' }}>
            <button type="submit" className="btn-secondary" disabled={savingAddress || !address.trim()}>
              {savingAddress ? 'Saving…' : 'Save address'}
            </button>
            {addressSaved && <span className="form-success">Saved.</span>}
          </div>
        </form>

        <div>
          <p style={{ fontWeight: 600, marginBottom: 6 }}>Where drivers collect</p>

          {locked ? (
            <>
              <p style={{ margin: '0 0 6px' }}>
                This is Flash&apos;s own shop. Its location can only be changed by Flash.
              </p>
              {hasPin && (
                <p style={{ margin: 0 }}>
                  <MapsLink lat={profile.lat} lng={profile.lng} />
                </p>
              )}
            </>
          ) : (
            <>
              {hasPin && !candidate && (
                <p style={{ margin: '0 0 6px' }}>
                  Your pin is set. Drivers will collect from here.{' '}
                  <MapsLink lat={profile.lat} lng={profile.lng} />
                </p>
              )}
              {!hasPin && !candidate && (
                <p className="form-error" style={{ margin: '0 0 6px' }}>
                  Not set yet — Flash can&apos;t send a driver to collect until your shop&apos;s location is set.
                </p>
              )}

              {candidate ? (
                <div style={{ border: '1px solid #ccc', borderRadius: 4, padding: 12, marginBottom: 8 }}>
                  <p style={{ margin: '0 0 6px' }}>
                    Pin set — accurate to about {readableAccuracy(candidate.accuracy) || 'unknown'}.
                  </p>
                  <p style={{ margin: '0 0 10px' }}>
                    Is this where drivers should collect?{' '}
                    <MapsLink lat={candidate.lat} lng={candidate.lng} />
                  </p>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button type="button" className="btn-accept" onClick={handleConfirmPin} disabled={savingPin}>
                      {savingPin ? 'Saving…' : "Yes, that's my shop"}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleUseMyLocation}
                      disabled={savingPin || locating}
                    >
                      Try again
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handleUseMyLocation}
                  disabled={locating}
                >
                  {locating ? 'Finding your shop…' : "Use my shop's location"}
                </button>
              )}

              {pinSaved && <p className="form-success" style={{ marginTop: 8 }}>Saved. Drivers will collect from here.</p>}
              {pinError && <p className="form-error" style={{ marginTop: 8 }}>{pinError}</p>}
            </>
          )}
        </div>
      </section>

      {/* ── Step 2: how the shop looks ────────────────────────────────── */}
      <section style={{ maxWidth: 560 }}>
        <h2 style={{ fontSize: 18, marginBottom: 4 }}>How your shop looks</h2>
        <p style={{ color: '#6b7280', fontSize: 14, marginTop: 0 }}>
          This is what customers see on your shop page.
        </p>

        <div style={{ marginBottom: 16 }}>
          <p style={{ fontWeight: 600, margin: '0 0 2px' }}>Shop logo</p>
          <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>
            A square picture works best. JPG or PNG, up to 10 MB.
          </p>
          <input
            ref={logoInput}
            id="shop-logo"
            type="file"
            accept="image/jpeg,image/png"
            onChange={(e) => handlePickImage('logo', e.target.files?.[0])}
            style={{ display: 'none' }}
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => logoInput.current?.click()}
            disabled={uploading !== null}
          >
            {uploading === 'logo' ? 'Uploading…' : 'Choose a logo'}
          </button>
        </div>

        <div style={{ marginBottom: 16 }}>
          <p style={{ fontWeight: 600, margin: '0 0 2px' }}>Cover photo</p>
          <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>
            A wide photo across the top of your shop page. JPG or PNG, up to 10 MB.
          </p>
          <input
            ref={coverInput}
            id="shop-cover"
            type="file"
            accept="image/jpeg,image/png"
            onChange={(e) => handlePickImage('cover', e.target.files?.[0])}
            style={{ display: 'none' }}
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => coverInput.current?.click()}
            disabled={uploading !== null}
          >
            {uploading === 'cover' ? 'Uploading…' : 'Choose a cover photo'}
          </button>
        </div>

        {uploadError && <p className="form-error" style={{ marginBottom: 12 }}>{uploadError}</p>}

        <form onSubmit={handleSaveDescription} style={{ marginBottom: 20 }}>
          <label htmlFor="shop-description" style={{ display: 'block', fontWeight: 600, marginBottom: 2 }}>
            About your shop
          </label>
          <p style={{ color: '#6b7280', fontSize: 13, margin: '0 0 6px' }}>
            A sentence or two about what you sell.
          </p>
          <textarea
            id="shop-description"
            value={description}
            maxLength={DESCRIPTION_MAX}
            rows={3}
            onChange={(e) => { setDescription(e.target.value); setLookSaved(false); }}
            style={{ width: '100%', padding: 8 }}
          />
          <p style={{ color: '#6b7280', fontSize: 13, margin: '4px 0 0' }}>
            {description.length} of {DESCRIPTION_MAX} characters
          </p>
          <div style={{ marginTop: 8, display: 'flex', gap: 12, alignItems: 'center' }}>
            <button type="submit" className="btn-secondary" disabled={savingLook || !description.trim()}>
              {savingLook ? 'Saving…' : 'Save'}
            </button>
            {lookSaved && <span className="form-success">Saved.</span>}
          </div>
        </form>

        <div>
          <h3 style={{ fontSize: 16, marginBottom: 8 }}>What customers will see</h3>
          <div style={{ border: '1px solid #ccc', borderRadius: 4, overflow: 'hidden', maxWidth: 420 }}>
            {profile.banner_url
              ? <img src={profile.banner_url} alt="" style={{ width: '100%', height: 120, objectFit: 'cover', display: 'block' }} />
              : <div style={{ width: '100%', height: 120, background: '#f3f4f6' }} />}
            <div style={{ padding: 12, display: 'flex', gap: 12, alignItems: 'center' }}>
              {profile.logo_url
                ? <img src={profile.logo_url} alt="" style={{ width: 48, height: 48, borderRadius: 8, objectFit: 'cover' }} />
                : <div style={{ width: 48, height: 48, borderRadius: 8, background: '#f3f4f6' }} />}
              <div>
                <p style={{ margin: 0, fontWeight: 600 }}>{profile.name}</p>
                <p style={{ margin: 0, color: '#6b7280', fontSize: 13 }}>
                  {profile.description || 'No description yet.'}
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>
    </PortalLayout>
  );
}
