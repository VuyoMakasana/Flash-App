import React, { useCallback, useEffect, useState } from 'react';
import { ApiClient } from 'adminjs';
import { Box, H2, H4, Text, Button, Badge, Link } from '@adminjs/design-system';

// Partner stores Stage 0 PR 9: the store review screen.
//
// One page that answers "which shops need me?" and "what is the state of this
// shop?", built on the same custom-page pattern as UserLookup and
// FleetClusters: a server-side handler (adminPanel.js's pages.storeReview)
// does every read, this component only renders it.
//
// WHY EVERY ACTION ON A SHOP IS A LINK, NOT A POST. (The announcement below
// is the one POST: it is about every shop, so no record page could hold it.)
//
// The store lifecycle actions already exist on the `stores` resource, and
// three of them need a typed value (a rejection reason, a suspension reason,
// a test account's email, an order number) which AdminJS collects through a
// registered component. Re-rendering those forms here would put the field
// names and the warning copy in a second place, and nothing in this repo can
// render an AdminJS panel in a test to catch them drifting apart. So each
// button navigates to the action's OWN url -- exactly what clicking it in the
// record menu does -- and the form the founder fills in is the one that is
// already proven. The cost is one page transition per action; the benefit is
// that there is precisely one definition of every write and every form.

const OK = '#0f9d58';
const BAD = '#d93025';

function when(value, fallback = 'never') {
  if (!value) return fallback;
  return new Date(value).toLocaleString('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });
}

function Gate({ label, pass }) {
  return (
    <Box flex flexDirection="row" alignItems="center" mb="sm">
      <Text fontWeight="bold" color={pass ? OK : BAD} mr="default" style={{ width: 18 }}>
        {pass ? '\u2713' : '\u2717'}
      </Text>
      <Text color={pass ? 'grey80' : BAD}>{label}</Text>
    </Box>
  );
}

function Fact({ label, children }) {
  return (
    <Box mb="default">
      <Text fontSize="sm" color="grey60">{label}</Text>
      <Text>{children}</Text>
    </Box>
  );
}

function StatusBadge({ status, isActive }) {
  const variant = status === 'approved' && isActive ? 'success'
    : status === 'suspended' || status === 'rejected' ? 'danger'
      : 'info';
  return <Badge variant={variant}>{status}</Badge>;
}

const StoreReview = () => {
  const [list, setList] = useState(null);
  const [labels, setLabels] = useState({});
  const [buckets, setBuckets] = useState({});
  const [detail, setDetail] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const [announcement, setAnnouncement] = useState(null);
  const [announcing, setAnnouncing] = useState(false);

  const api = new ApiClient();

  // The server words every answer and decides whether a send is allowed; this
  // only shows it. The send button exists only after a preview that said yes.
  const announce = async (request) => {
    setAnnouncing(true);
    try {
      const response = await api.getPage({ pageName: 'storeReview', ...request });
      setAnnouncement(response.data.announcement);
    } catch (err) {
      setAnnouncement({
        canSend: false,
        message: 'No answer came back. If you pressed Send, preview again to see which shops still need it.',
      });
    } finally {
      setAnnouncing(false);
    }
  };
  const previewAnnouncement = () => announce({ params: { announcement: 'preview' } });
  const sendAnnouncement = () => {
    const data = new FormData();
    data.append('announcement', 'send');
    announce({ method: 'post', data });
  };

  const loadList = useCallback(async () => {
    setError(null);
    try {
      const response = await api.getPage({ pageName: 'storeReview' });
      setList(response.data.stores || []);
      setLabels(response.data.gateLabels || {});
      setBuckets(response.data.bucketLabels || {});
    } catch (err) {
      setError(err.message || 'The review list could not be loaded.');
    }
  }, []);

  const loadDetail = useCallback(async (storeId) => {
    setBusy(true);
    setError(null);
    setSelected(storeId);
    try {
      const response = await api.getPage({ pageName: 'storeReview', params: { storeId } });
      setDetail(response.data.detail || null);
      if (!response.data.detail) setError('That shop no longer exists.');
    } catch (err) {
      setError(err.message || 'That shop could not be loaded.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { loadList(); }, [loadList]);

  // An alert links straight to one shop: ?storeId=<id>. Read once, on mount.
  useEffect(() => {
    const fromLink = new URLSearchParams(window.location.search).get('storeId');
    if (fromLink) loadDetail(fromLink);
  }, [loadDetail]);

  const actionUrl = (storeId, actionName) => (
    `/admin-panel/resources/stores/records/${storeId}/${actionName}`
  );

  const renderRow = (store) => (
    <Box
      key={store.id}
      flex
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      p="default"
      mb="sm"
      variant={selected === store.id ? 'grey' : 'white'}
      style={{ borderBottom: '1px solid #eee', cursor: 'pointer' }}
      onClick={() => loadDetail(store.id)}
      data-testid={`store-row-${store.id}`}
    >
      <Box>
        <Text fontWeight="bold">{store.name}</Text>
        <Text fontSize="sm" color="grey60">
          {store.exempt
            ? 'Flash\u2019s own shop \u2014 exempt from the gates'
            : store.missing.length === 0
              ? 'All five gates pass \u2014 visible to customers'
              : `Missing: ${store.missing.map((k) => labels[k] || k).join(', ')}`}
        </Text>
      </Box>
      <StatusBadge status={store.status} isActive={store.is_active} />
    </Box>
  );

  const renderBucket = (key) => {
    const rows = (list || []).filter((s) => s.bucket === key);
    if (!rows.length) return null;
    return (
      <Box mb="xl" key={key}>
        <H4 mb="default">{buckets[key] || key} ({rows.length})</H4>
        {rows.map(renderRow)}
      </Box>
    );
  };

  const needsAttention = (list || []).some((s) => s.bucket);

  return (
    <Box p="xl">
      <H2 mb="lg">Store review</H2>

      {error ? (
        <Box variant="grey" p="lg" mb="lg">
          <Text color={BAD}>{error}</Text>
        </Box>
      ) : null}

      <Box variant="white" p="lg" mb="xl" data-testid="launch-announcement">
        <H4 mb="sm">Tell shop owners that partner shops are open</H4>
        <Text mb="default">
          Emails the owner of every approved partner shop that hasn’t had it yet. Preview it first.
        </Text>
        {announcement ? (
          <Box mb="default">
            {announcement.alreadySent ? <Text mb="sm">{announcement.alreadySent}</Text> : null}
            <Text mb="sm" fontWeight="bold">{announcement.message}</Text>
            {announcement.noOwner ? <Text mb="sm">{announcement.noOwner}</Text> : null}
          </Box>
        ) : null}
        <Button onClick={previewAnnouncement} disabled={announcing} variant="light" size="sm" mr="default">
          Preview
        </Button>
        {announcement && announcement.canSend ? (
          <Button onClick={sendAnnouncement} disabled={announcing} variant="primary" size="sm">
            {announcing ? 'Sending…' : 'Send to these shops'}
          </Button>
        ) : null}
      </Box>

      {list === null ? <Text>Loading…</Text> : null}

      {list && !needsAttention ? (
        <Box variant="grey" p="lg" mb="xl">
          <Text>Nothing needs you right now.</Text>
        </Box>
      ) : null}

      {list ? ['new_application', 'ready_for_test_order', 'lost_a_gate'].map(renderBucket) : null}

      {list && list.length ? (
        <Box mb="xl">
          <H4 mb="default">Every shop ({list.length})</H4>
          {list.map(renderRow)}
        </Box>
      ) : null}

      {busy ? <Text>Loading that shop…</Text> : null}

      {detail ? (
        <Box variant="white" p="xl" mt="xl">
          <H2 mb="sm">{detail.store.name}</H2>
          <Box mb="lg">
            <StatusBadge status={detail.store.status} isActive={detail.store.is_active} />
          </Box>

          <H4 mb="default">The application</H4>
          <Fact label="Owner">{detail.store.owner_name || 'not given'}</Fact>
          <Fact label="Email">{detail.store.owner_email || 'none on file'}</Fact>
          <Fact label="Phone">{detail.store.owner_phone || 'not given'}</Fact>
          <Fact label="Address">{detail.store.address || 'not given'}</Fact>
          <Fact label="Applied">{when(detail.store.created_at)}</Fact>
          <Fact label="Decided">{when(detail.store.reviewed_at, 'not yet')}</Fact>
          {detail.store.rejection_reason ? (
            <Fact label="Rejection reason given">{detail.store.rejection_reason}</Fact>
          ) : null}

          <H4 mt="xl" mb="default">The five gates</H4>
          {detail.gates && detail.gates.exempt ? (
            <Text mb="default">
              Flash’s own shop. It is exempt from every gate and is always visible.
            </Text>
          ) : null}
          {detail.gates ? Object.keys(detail.gates.gates).map((key) => (
            <Gate key={key} label={labels[key] || key} pass={detail.gates.gates[key]} />
          )) : null}
          {detail.gates && !detail.gates.exempt ? (
            <Text fontSize="sm" color="grey60" mt="sm">
              {detail.gates.sellable
                ? 'This shop is visible to customers.'
                : 'This shop is hidden from customers until every gate passes.'}
            </Text>
          ) : null}

          <H4 mt="xl" mb="default">Where to collect from</H4>
          {detail.location.maps_url ? (
            <Box>
              <Text mb="sm">{detail.location.lat}, {detail.location.lng}</Text>
              <Link href={detail.location.maps_url} target="_blank" rel="noopener noreferrer">
                Check on Google Maps
              </Link>
            </Box>
          ) : (
            <Text color={BAD}>No pin set. Every order from this shop is refused.</Text>
          )}

          <H4 mt="xl" mb="default">Where the money goes</H4>
          {detail.bank ? (
            <Box>
              <Fact label="Bank">{detail.bank.bank_name || detail.bank.bank_code}</Fact>
              <Fact label="Account">{'\u2022\u2022\u2022\u2022'}{detail.bank.account_last4}</Fact>
              <Fact label="In the name of">{detail.bank.account_name}</Fact>
              <Fact label="Set">{when(detail.bank.set_at)}</Fact>
              {!detail.bank.is_active ? (
                <Text color={BAD}>This account is no longer active.</Text>
              ) : null}
            </Box>
          ) : (
            <Text color={BAD}>No bank account yet.</Text>
          )}

          <H4 mt="xl" mb="default">The agreement</H4>
          <Fact label="Accepted">
            {detail.agreement.version
              ? `${detail.agreement.version} on ${when(detail.agreement.accepted_at)}`
              : 'not yet'}
          </Fact>
          <Fact label="Current version">
            {detail.agreement.current_version}
            {detail.agreement.current_is_draft ? ' \u2014 a DRAFT, which satisfies no gate' : ''}
          </Fact>

          <H4 mt="xl" mb="default">Products</H4>
          <Fact label="Active, on sale now">
            {detail.gates ? detail.gates.activeProducts : 0}
            {detail.gates && detail.gates.productsNeeded > 0
              ? ` \u2014 ${detail.gates.productsNeeded} more needed`
              : ''}
          </Fact>

          <H4 mt="xl" mb="default">The test order</H4>
          {detail.test_window ? (
            <Fact label="Test window">
              {detail.test_window.open
                ? `OPEN until ${when(detail.test_window.expires_at)} \u2014 one customer account is paired with this shop`
                : `closed (last opened ${when(detail.test_window.opened_at)})`}
            </Fact>
          ) : (
            <Fact label="Test window">never opened</Fact>
          )}
          {detail.test_order ? (
            <Box>
              <Fact label="Verified">{when(detail.test_order.verified_at)}</Fact>
              <Fact label="Order">{detail.test_order.order_number || 'number not found'}</Fact>
              <Fact label="The shop’s share of it">
                {detail.test_order.store_share_cents != null
                  ? `R${(Number(detail.test_order.store_share_cents) / 100).toFixed(2)}`
                  : 'not recorded'}
              </Fact>
            </Box>
          ) : (
            <Fact label="Verified">not yet — this is the last gate</Fact>
          )}

          <H4 mt="xl" mb="default">What to do</H4>
          <Box flex flexWrap="wrap" style={{ gap: 8 }}>
            {['approveStore', 'rejectStore', 'suspendStore', 'reactivateStore',
              'openTestWindow', 'closeTestWindow', 'markTestOrderVerified'].map((name) => (
                <Button
                  key={name}
                  as="a"
                  href={actionUrl(detail.store.id, name)}
                  variant="light"
                  size="sm"
                >
                  {name}
                </Button>
              ))}
          </Box>
          <Text fontSize="sm" color="grey60" mt="sm">
            Each opens the action’s own form. An action that does not apply to this
            shop right now will say so there.
          </Text>

          <H4 mt="xl" mb="default">Recent events</H4>
          {detail.events.length === 0 ? <Text color="grey60">Nothing recorded yet.</Text> : null}
          {detail.events.map((event, i) => (
            <Box key={`${event.action_type}-${i}`} mb="sm">
              <Text fontSize="sm">
                <strong>{event.action_type}</strong>
                {' \u2014 '}
                {event.actor === 'flash' ? 'Flash' : 'the shop'}
                {' \u2014 '}
                {when(event.created_at)}
              </Text>
              {event.metadata ? (
                <Text fontSize="sm" color="grey60">{JSON.stringify(event.metadata)}</Text>
              ) : null}
            </Box>
          ))}

          <Box mt="xl">
            <Button onClick={() => loadDetail(detail.store.id)} variant="light" size="sm">
              Refresh this shop
            </Button>
          </Box>
        </Box>
      ) : null}
    </Box>
  );
};

export default StoreReview;
