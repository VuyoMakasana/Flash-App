# Live tracking & chat reliability audit — 22 December 2026

**Scope (as asked):** can a customer *always* see their driver live on the map, and chat
with them in the app, reliably, however many people use the app at once? Covers sockets
and reconnects, background location, the tracking poller, the chat send/receive paths,
race conditions and load.

**Method:** read-only. No code changed, no production, Render, Supabase or Paystack
access, no migrations, no feature switches. Everything below is from the source on
`main` at `867e99c`. Where a claim depends on production configuration or a real device, it
is marked **"I could not verify this."**

**Files read in full:** `backend/src/socket/socketServer.js`,
`backend/src/models/Driver.js` (`updateLocation`), `backend/src/models/Message.js`,
`backend/src/controllers/messageController.js`, `backend/src/controllers/driverController.js`
(`updateLocation`), `backend/src/routes/messageRoutes.js`, `backend/src/server.js`
(socket + Redis + cron wiring), `flash-user-app/services/liveSocket.js`,
`flash-user-app/screens/TrackingScreen.js`, `flash-user-app/screens/ChatScreen.js`,
`flash-driver-app/app/driver/chat.js`, `flash-driver-app/tasks/backgroundLocationTask.js`,
`flash-driver-app/hooks/useOnlineHeartbeat.js`.

---

## 1. How it works today (the path the data actually takes)

**Driver position → customer map**

1. The driver app starts an `expo-location` background task
   (`backgroundLocationTask.js`): `LOCATION_INTERVAL_MS = 10_000`,
   `LOCATION_DISTANCE_METERS = 20`. It reads the access token from SecureStore and the
   active order id from AsyncStorage and **POSTs** `/api/drivers/location` (HTTP, not
   socket), with one 401-refresh-and-retry.
2. `driverController.updateLocation` → `Driver.updateLocation` (`models/Driver.js:306`+):
   verifies the driver owns the order, `UPDATE drivers SET current_lat, current_lng`
   (`Driver.js:315`), inserts into `driver_locations` **every 5th ping**
   (`Driver.js:319-324`), reads the order, computes an ETA, then
   `io.to('order:'+orderId).emit('driver_location', {…, eta})` (`Driver.js:352`).
3. The customer's `TrackingScreen` is in room `order:<id>` because it emitted
   `track_order` on connect, and moves the marker.
4. If the socket is down, `TrackingScreen` falls back to polling `getOrder` every
   `FALLBACK_POLL_MS = 30 s` and reads `order.driver_lat/driver_lng`.

**Chat**

- Sending is **HTTP** (`POST /api/messages`, `messageLimiter` 20/min, body validated
  non-empty and ≤500 chars). This is a good decision: chat send works even with the
  socket down.
- Receiving is socket-only: `Message.sendMessage` emits `new_message` to
  `order:<id>` (`Message.js:117`) **and** to the recipient's personal room
  (`Message.js:123`), plus a push via `notificationService.notifyNewMessage`.
- The customer joins chat via `track_order` (which joins both `order:` and `chat:`);
  the driver joins via `join_order_chat`.

**Socket auth**

- Handshake verifies the JWT and checks `revoked_tokens`.
- A 14-minute `setInterval` re-verifies `socket.handshake.auth.token`; on expiry it emits
  `auth_expired` and disconnects (`socketServer.js:143-156`).
- The client's `auth: (cb) => …` callback re-reads the current token on every reconnect
  attempt, and `auth_expired` / `connect_error` trigger `refreshAndReconnect()` with a
  30 s minimum gap (`liveSocket.js`).

### What is already working well

These are load-bearing and should not be "improved" casually:

- Handshake auth **plus** a revocation check — a revoked token cannot hold a socket open.
- The G-C/G4 token-refresh-and-reconnect design: expiry is handled without the customer
  seeing anything.
- Both clients **re-join their rooms and re-sync state on `connect`**, so a reconnect is
  self-healing rather than silently dead.
- FI-023's single tracking poller (no duplicate pollers stacking up).
- Chat send over HTTP, so a dead socket does not block sending.
- `new_message` de-duplicated by message id on the client, so the double emit is harmless.
- A push notification covers messages missed while the app is closed.
- Both `defineTask` and `startBackgroundLocation` are guarded for Expo Go.

---

## 2. Findings

Ranked Critical → Low. Each has a production-ready fix. **No fix below has been
written or tested** — this is the audit only.

### Critical

**None.** I found no defect that reliably breaks tracking or chat for a normal order on
the current single-instance deployment. The two High findings below are a privacy leak and
a correctness bug in the position shown, not an outage.

---

### High

#### T-01 — A reassigned driver is never removed from the order's rooms (privacy)

`track_order` (`socketServer.js:165`) and `join_order_chat` (`socketServer.js:231`) join
`order:<id>` and `chat:<id>` **for the life of the socket**. The only `socket.leave` calls
in the whole backend are client-initiated (`socketServer.js:177,178` in `stop_tracking`,
`:227` leave-driver-pool, `:243` leave-order-chat) — verified by
`grep -rn "socket.leave\|socketsLeave\|disconnectSockets" backend/src`, which returns
those four lines and nothing else. **Nothing server-side ever evicts a socket from an
order room.**

So when the 10-minute `reassign-stuck-assigned-orders` cron (`src/server.js:502`) moves an
order to a new driver — or an admin reassigns one — the **previous** driver's socket stays
in `order:<id>` and `chat:<id>` and keeps receiving:

- `driver_location` broadcasts (the **new** driver's live position),
- `new_message` (the customer's messages to the new driver),
- that order's status events.

They cannot *send*: `Message.sendMessage` re-checks ownership and `canAccessOrderRoomCached`
denies a *new* join after its 30 s TTL. But passive reading continues until the app is
closed or the socket drops. The customer has no way to know.

**Severity:** High. It needs a reassignment to happen, and the reader is a vetted driver
rather than an outsider, so it is not Critical — but it is customer chat content and live
order data going to someone no longer on the order, which is a POPIA exposure.

**Production-ready fix** — evict on the state change, where the reassignment already
happens, not on a timer:

1. In `orderStateMachineService.assignDriver()` (and wherever an admin reassign runs),
   after the transaction commits, call a new helper:
   ```js
   // backend/src/socket/socketServer.js — export alongside getIO()
   async function evictFromOrderRooms(orderId, exceptUserId) {
     const io = getIO();
     if (!io) return;
     const sockets = await io.in(`order:${orderId}`).fetchSockets();
     for (const s of sockets) {
       if (s.data?.userId === exceptUserId) continue;      // keep the customer
       if (s.data?.role !== 'driver') continue;            // only evict drivers
       s.leave(`order:${orderId}`);
       s.leave(`chat:${orderId}`);
     }
   }
   ```
   then let the newly assigned driver re-join normally.
2. Invalidate that order's entries in `orderAccessCache` at the same moment, so the 30 s
   TTL cannot let the old driver relay back in (see T-07).
3. Do the same on `delivered`/`completed`/`cancelled`, so rooms do not accumulate
   membership for the life of the app session.

`fetchSockets()` is adapter-aware, so this works once Redis is in place too. Cost: one
adapter round-trip per reassignment — negligible at Flash's volume.

#### T-02 — The background task posts the **oldest** position in a batch

`backgroundLocationTask.js:87`:

```js
const { latitude: lat, longitude: lng } = data.locations[0].coords;
```

`expo-location` delivers `data.locations` as a **batch**, oldest first, whenever the OS
has been holding updates (the phone was asleep, the app was frozen, the radio was
coalescing). Taking index `0` posts the *stalest* fix in the batch and discards every
newer one.

Visible effect for the customer: after any period where the OS queued updates, the marker
jumps to a position the driver already left, and can appear to move **backwards**. The ETA
computed from it is wrong for the same reason. This is the single most likely cause of
"the map says he's somewhere he isn't."

**Production-ready fix:** take the newest fix in the batch, and guard the empty case:

```js
const locations = data?.locations;
if (!Array.isArray(locations) || locations.length === 0) return;
const newest = locations.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
const { latitude: lat, longitude: lng } = newest.coords;
```

Keep posting exactly one point per batch (do not start sending arrays — that would change
the endpoint's contract and the `driver_locations` write pattern). If the history trail
later matters, that is a separate, deliberate change.

---

### Medium

#### T-03 — No validation of `lat`/`lng` on either write path

`driverController.js:250` is the whole check:

```js
if (!lat || !lng) { /* 400 */ }
```

There is **no type check and no range check**. A string, `NaN`, `null` inside an object,
or coordinates in Antarctica are all accepted, written to `drivers.current_lat/lng`,
persisted to `driver_locations`, fed into the ETA calculation and broadcast to the
customer's map. The socket handler `driver_location_update` (`socketServer.js:182`)
relays `{lat, lng}` straight through with no validation at all.

**Production-ready fix:** validate once, in the controller, using the project's existing
`express-validator` middleware rather than hand-rolled checks:

```js
// backend/src/routes/driverRoutes.js
validate([
  body('lat').isFloat({ min: -90,  max: 90  }).withMessage('Invalid latitude'),
  body('lng').isFloat({ min: -180, max: 180 }).withMessage('Invalid longitude'),
])
```

and apply the same two range checks inside the socket handler before relaying. Note this
also fixes T-10 (`!lat` rejects a legitimate `0`).

#### T-04 — Chat has no fallback while the socket is down

`TrackingScreen` polls every 30 s when disconnected. `ChatScreen` has **no poller**: with
the socket down, the customer sees nothing new until socket.io reconnects. They can still
*send* (HTTP), which makes it worse — it looks like the driver is ignoring them.

Mitigated by: re-`loadHistory()` on reconnect, and the push notification. Not mitigated if
the app is foregrounded with a wedged socket, which is exactly the Render-cold-start case
(FI-070).

**Production-ready fix:** mirror the pattern `TrackingScreen` already uses — a single
poller started on `disconnect`/`connect_error`, cleared on `connect` and on unmount,
calling the existing `getMessages(orderId)` and merging by `m.id` (the de-dupe is already
there). Use 15 s for chat rather than 30 s, and stop it when the screen is not focused, so
a backgrounded chat screen costs nothing.

#### T-05 — WebSocket-only transport, no polling fallback

`liveSocket.js` sets `transports: ['websocket']`. On a network that blocks or mangles
WebSocket upgrades — some South African corporate Wi-Fi, some captive portals, a few
mobile APN proxies — the socket **never** connects, and the customer silently falls back
to the 30 s poller for tracking and gets nothing at all for chat (T-04).

**I could not verify this** actually happens on any specific SA carrier; it is a known
class of failure, not an observed one.

**Production-ready fix:** `transports: ['websocket', 'polling']` and let socket.io
upgrade. This is the library's default for a reason. Confirm the backend has no
WebSocket-only assumption (it does not — it is a stock socket.io server) and that Render's
proxy passes long-poll requests (it does for ordinary HTTP).

#### T-06 — The Redis adapter is attached *after* the server accepts connections

`src/server.js:309-329`: the server starts listening, and the Redis adapter is attached
inside an **async IIFE afterwards**. Sockets that connect in that window are registered in
the in-memory adapter and are not reachable from another instance. A Redis failure logs
only `[Redis] Redis unavailable — running single-instance mode` (`server.js:326`) and the
process carries on.

On a single instance this is harmless. On two or more instances it means some customers
never receive `driver_location` or `new_message` at all, because the emitting instance
cannot reach their socket — and the only symptom is one warning line in the logs.

**I could not verify this**: I do not know whether `REDIS_URL` is set in production or how
many instances Render runs. Both are founder-only checks.

**Production-ready fix:**
1. `await` the adapter attachment **before** `server.listen()`.
2. If `REDIS_URL` is set and Redis fails, **fail startup** rather than degrading silently —
   a instance that cannot see its peers is worse than one that does not start. If
   `REDIS_URL` is unset, carry on single-instance as today.
3. Add a startup log line stating which mode is active, so the deployment is self-evident.

#### T-07 — The 30 s access-cache TTL outlives a reassignment

`ORDER_ACCESS_CACHE_TTL_MS = 30_000` (`socketServer.js:82`) caches "may this socket touch
this order". For up to 30 s after a reassignment or cancellation, a stale `allowed: true`
lets the old driver still pass the gate on `driver_location_update`.

**Production-ready fix:** export a `invalidateOrderAccess(orderId)` and call it from
`assignDriver()` and from `updateOrderStatus()` on terminal states. Pairs with T-01 —
fixing one without the other leaves a 30 s hole.

#### T-08 — Per-ping database cost

Every location ping costs roughly 3–5 queries: the ownership check, `UPDATE drivers`, the
order `SELECT` for the ETA, and every 5th ping an `INSERT INTO driver_locations`. At 10 s
intervals that is ~6 pings/minute/active driver, so ~20–30 queries per driver per minute,
plus one `getOrder` per tracking customer every 30 s while their socket is down.

At today's volume this is fine. At ~50 concurrent deliveries it is ~1 500 queries/minute
on the location path alone, against a Render Postgres instance that also serves ordering
and the portal.

**Production-ready fix (do not do this yet — it is premature at current volume):** the ETA
`SELECT` is the wasteful one; it re-reads the same order on every ping. Cache the order's
destination in memory keyed by order id with a short TTL, or fold the needed columns into
the ownership check that already runs. Measure first — `pg_stat_statements` on the test
database, not production.

---

### Low

#### T-09 — `Driver._pingCounters` is an unbounded in-memory Map

`Driver.js:13` — a static `Map` incremented per driver (`:319-320`) and **never pruned**.
One entry per driver who has ever pinged since the process started. Tiny (a UUID key and
an integer), so it is a slow leak rather than a real one, but it is unbounded by design.
It is also per-instance, so "every 5th ping" drifts once there is more than one instance —
the `driver_locations` history becomes irregular.

**Production-ready fix:** delete the driver's entry when the order reaches a terminal
state, or key the counter in Redis when Redis is present. Lowest-risk version: cap the Map
and clear it wholesale when it exceeds, say, 10 000 entries.

#### T-10 — `if (!lat || !lng)` rejects latitude or longitude `0`

`driverController.js:250`. Irrelevant for South Africa (lat ≈ −26, lng ≈ 28), so this is
Low rather than Medium, but it is a latent correctness bug. Fixed by T-03's
`isFloat({min,max})`.

#### T-11 — Socket rate limits are keyed on `socket.id`

`createSocketRateLimiter` (`socketServer.js:28`) keys its window on `socket.id`, which
changes on every reconnect — so a client that reconnects resets its own limit. Also
`stop_tracking` and `leave_order_chat` are not rate-limited at all.

**Production-ready fix:** key on `socket.data.userId` instead of `socket.id`. One line, and
it survives reconnects. Each limiter also owns a module-level `setInterval`
(`socketServer.js:32`, `:85`) — harmless in a long-lived server, worth knowing about in
tests.

#### T-12 — `driver_location_update` is unused surface

Neither app emits `driver_location_update`; the driver app posts over HTTP instead. The
handler (`socketServer.js:182`) is therefore reachable, authenticated, unvalidated and
currently un-exercised — an API that nothing tests and nothing uses. Either validate it
(T-03) and keep it as the intended future path, or remove it. Removing is the smaller
surface; keeping it is fine if it is validated.

#### T-13 — `new_message` is emitted twice

`Message.js:117` (order room) and `:123` (recipient's personal room). A client in both
rooms receives two copies. Harmless today because the client de-dupes by `m.id` — recorded
so nobody "fixes" the de-dupe later and reintroduces double messages.

---

## 3. Can a customer *always* see their driver?

Honest answer, by failure mode:

| Situation | Map | Chat |
|---|---|---|
| Normal, socket up | Yes, within ~10 s of a real move | Yes, instant |
| Socket down, app open | Yes, within 30 s (poller) | **No** (T-04) |
| WebSocket blocked by the network | Degraded to the 30 s poller (T-05) | **No** (T-04, T-05) |
| Phone asleep / OS batching locations | Stale or backwards marker (T-02) | Unaffected |
| Driver app killed by the OS | No new positions at all | Unaffected |
| Access token expires mid-delivery | Yes — refresh-and-reconnect works | Yes |
| Two or more backend instances without Redis | Possibly never (T-06) | Possibly never (T-06) |
| After a reassignment | Yes — and so does the old driver (T-01) | Same |

The gap between "always" and today is: **T-02** (the position shown can be wrong),
**T-04** (chat has no fallback), **T-05** (one network class gets no socket at all) and
**T-06** (correctness at more than one instance). T-01 is a privacy fix rather than a
reliability one.

There is also a hard limit nothing in the code can fix: if the driver's phone kills the
background task, there is no position to show. The app cannot distinguish "driver has not
moved" from "we stopped hearing from the driver." A **staleness indicator** on the
customer's map — "last updated 4 minutes ago" when the newest fix is older than ~90 s — is
the single highest-value customer-facing addition here, and is purely additive.

---

## 4. Race conditions examined

- **Two drivers accepting one order** — already handled: `assignDriver()` runs in a
  transaction with `SELECT … FOR UPDATE`. No issue found.
- **Reassignment vs. room membership** — T-01 and T-07. Real.
- **Reconnect vs. poller** — `TrackingScreen` stops the poller on `connect` and starts at
  most one on `disconnect`; FI-023 already fixed the duplicate-poller case. No issue found.
- **Concurrent pings from one driver** — the `UPDATE drivers SET current_lat…` is a
  last-write-wins single-row update. Out-of-order arrival of two in-flight pings can write
  the older one last. Low impact at a 10 s cadence; would need a `WHERE updated_at <
  $timestamp` guard to be strictly correct. Not worth doing on its own; worth folding in
  if `updateLocation` is touched for T-03.
- **`_pingCounters` across instances** — T-09.
- **Message ordering** — messages are ordered by `created_at` from the database on
  history load, and appended in arrival order live. Two messages in the same millisecond
  could display out of order on one client and not another. Cosmetic; not recorded as an FI.

---

## 5. What I could not verify

- Whether `REDIS_URL` is set in production, and how many instances Render runs (T-06).
  Render env vars are write-only via the API — a founder-only dashboard check.
- Real-device background-location behaviour on iOS and Android (T-02's severity depends on
  how often the OS actually batches). Needs a real delivery with a real phone.
- Whether any South African carrier or Wi-Fi blocks WebSocket upgrades (T-05).
- Actual production query load on the location path (T-08) — I will not query production.
- Whether reassignments have in fact happened in production, i.e. whether T-01 has already
  leaked anything. Checking that means reading production data.

---

## 6. Recommended order, if these become PRs

Smallest-risk, highest-value first. Each is independently shippable.

1. **T-02** (newest-fix) — one file, few lines, fixes the wrong position the customer sees.
   Driver app only; needs a driver OTA (**not** runtime 1.0.0).
2. **T-03 + T-10** (validation) — backend only, uses existing `validate()` middleware.
3. **T-04** (chat fallback poller) — customer app only, mirrors an existing proven pattern.
4. **T-01 + T-07** (room eviction + cache invalidation) — backend only; must ship together.
5. **T-05** (`transports`) — one line, but it changes connection behaviour for every
   customer, so it wants its own PR and a real-device check.
6. **T-06** (Redis ordering) — touches startup; worth doing before any second instance.
7. **T-09, T-11, T-12, T-13** — housekeeping, batch into one PR when convenient.

A staleness indicator on the map (§3) is not a bug fix and is not in this list; it is a
product decision for the founder.

**Nothing in this audit has been implemented. No behaviour has changed.**
