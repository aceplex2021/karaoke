#!/usr/bin/env node
/**
 * Synthetic SSE load test for the karaoke app.
 *
 * Simulates N clients connected to one room via SSE, a host bursting
 * reorder/move-to-top actions, and parallel /state fetches. Measures SSE
 * event delivery latency and /state latency under fan-out load.
 *
 * Node 18+, no external dependencies (global fetch + web streams).
 *
 * AUTH CONSTRAINTS (discovered from the codebase):
 * - POST /api/rooms/create and /api/rooms/join require a Google (NextAuth)
 *   session cookie. There is NO headless way to create distinct users —
 *   every kara_user comes from Google OAuth.
 * - Everything else used here (SSE stream, add-youtube, reorder, state,
 *   approve-user) trusts IDs in the request and needs no session.
 *
 * Therefore the script supports two modes:
 *   1. SESSION_COOKIE set  -> creates a fresh room as the signed-in host,
 *      then calls /join CONNECTIONS times with that same session (exercises
 *      the join endpoint; it cannot create distinct users).
 *   2. ROOM_CODE set       -> reuses an existing active room; host user id
 *      is taken from the room record. No cookie needed. Join phase skipped.
 *
 * Config (env):
 *   BASE_URL       default https://kara2.4voice.ai
 *   CONNECTIONS    default 50   (SSE streams / parallel state fetches)
 *   SONGS          default 20   (YouTube queue items added)
 *   ACTIONS        default 30   (host reorder burst, over ~15s)
 *   SESSION_COOKIE full Cookie header value of a signed-in host session,
 *                  e.g. "__Secure-next-auth.session-token=..."
 *   ROOM_CODE      existing room code to reuse instead of creating one
 *   READ_ONLY      "1" = no mutations at all: SSE connections + parallel
 *                  /state fetches only. Safe against a live room.
 *
 * Usage:
 *   SESSION_COOKIE="__Secure-next-auth.session-token=..." node scripts/load-test-sse.mjs
 *   ROOM_CODE=ABC123 node scripts/load-test-sse.mjs
 */

const BASE_URL = (process.env.BASE_URL || 'https://kara2.4voice.ai').replace(/\/+$/, '');
const CONNECTIONS = parseInt(process.env.CONNECTIONS || '50', 10);
const SONGS = parseInt(process.env.SONGS || '20', 10);
const ACTIONS = parseInt(process.env.ACTIONS || '30', 10);
const SESSION_COOKIE = process.env.SESSION_COOKIE || '';
const ROOM_CODE = process.env.ROOM_CODE || '';
const READ_ONLY = process.env.READ_ONLY === '1';

const BURST_WINDOW_MS = 15_000;
const OVERALL_TIMEOUT_MS = 90_000;
const EVENT_WAIT_TIMEOUT_MS = 10_000;

const httpErrors = new Map(); // endpoint -> { status -> count }
const sseConns = []; // per-connection state

function recordHttpError(endpoint, status) {
  if (!httpErrors.has(endpoint)) httpErrors.set(endpoint, new Map());
  const byStatus = httpErrors.get(endpoint);
  byStatus.set(status, (byStatus.get(status) || 0) + 1);
}

function fatal(msg, err) {
  console.error(`\nFATAL: ${msg}`);
  if (err) console.error(err);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function fmtMs(v) {
  return v == null ? 'n/a' : `${v.toFixed(0)}ms`;
}

function summarize(label, values) {
  const sorted = [...values].sort((a, b) => a - b);
  console.log(
    `  ${label}: n=${sorted.length}  p50=${fmtMs(percentile(sorted, 50))}  p95=${fmtMs(
      percentile(sorted, 95)
    )}  max=${fmtMs(sorted.length ? sorted[sorted.length - 1] : null)}`
  );
}

/** JSON fetch wrapper that records HTTP errors by endpoint label. */
async function api(label, path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) recordHttpError(label, res.status);
  return { ok: res.ok, status: res.status, body };
}

/** Random 11-char YouTube-shaped video id, unique per run. */
const runTag = Date.now().toString(36);
function fakeVideoId(i) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let id = '';
  while (id.length < 11) id += chars[Math.floor(Math.random() * chars.length)];
  // stamp index for uniqueness within the run (keeps it exactly 11 chars)
  const suffix = `${runTag}${i}`.slice(-5);
  return (id.slice(0, 11 - suffix.length) + suffix).slice(0, 11);
}

// ---------------------------------------------------------------------------
// SSE connection handling
// ---------------------------------------------------------------------------

function openSseConnection(index, roomId) {
  const conn = {
    index,
    connected: false,
    ready: false,
    events: 0,
    roomEvents: 0,
    dropped: false,
    error: null,
    waiters: [], // { t0, resolve, timer }
    controller: new AbortController(),
  };
  sseConns.push(conn);

  (async () => {
    try {
      const res = await fetch(`${BASE_URL}/api/realtime/stream?roomId=${encodeURIComponent(roomId)}`, {
        headers: { Accept: 'text/event-stream' },
        signal: conn.controller.signal,
      });
      if (!res.ok || !res.body) {
        recordHttpError('GET /api/realtime/stream', res.status);
        conn.error = `HTTP ${res.status}`;
        return;
      }
      conn.connected = true;

      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventName = 'message';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            // data: lines parsed implicitly; payload content not needed here
          }
          conn.events += 1;
          if (eventName === 'ready') conn.ready = true;
          if (eventName === 'room') {
            conn.roomEvents += 1;
            const now = performance.now();
            const waiters = conn.waiters;
            conn.waiters = [];
            for (const w of waiters) {
              clearTimeout(w.timer);
              w.resolve(now - w.t0);
            }
          }
        }
      }
      // Stream ended server-side (not via our abort)
      if (!conn.controller.signal.aborted) conn.dropped = true;
    } catch (err) {
      if (!conn.controller.signal.aborted) {
        conn.dropped = true;
        conn.error = err?.message || String(err);
      }
    }
  })();

  return conn;
}

/** Resolves with latency (ms) when the connection's next 'room' event arrives after t0, or null on timeout. */
function waitForRoomEvent(conn, t0) {
  return new Promise((resolve) => {
    const waiter = { t0, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      conn.waiters = conn.waiters.filter((w) => w !== waiter);
      resolve(null);
    }, EVENT_WAIT_TIMEOUT_MS);
    conn.waiters.push(waiter);
  });
}

/**
 * Cancel all outstanding waiters (used when an action failed so no event is
 * coming). Coarse — may also cancel waiters of an overlapping action — but
 * failures are rare since targets come from the local order model.
 */
function cancelAllWaiters() {
  for (const conn of sseConns) {
    for (const w of conn.waiters) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    conn.waiters = [];
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log('='.repeat(64));
  console.log('Karaoke SSE load test');
  console.log(`  BASE_URL=${BASE_URL}  CONNECTIONS=${CONNECTIONS}  SONGS=${SONGS}  ACTIONS=${ACTIONS}`);
  console.log('='.repeat(64));

  // Watchdog: hard-exit if something hangs
  const watchdog = setTimeout(() => {
    console.error(`\nFATAL: overall timeout (${OVERALL_TIMEOUT_MS / 1000}s) exceeded — aborting.`);
    for (const c of sseConns) c.controller.abort();
    process.exit(3);
  }, OVERALL_TIMEOUT_MS);

  // -------------------------------------------------------------------------
  // 1. Create or load the room
  // -------------------------------------------------------------------------
  let room = null;
  let hostUserId = null;

  if (ROOM_CODE) {
    console.log(`\n[setup] Reusing existing room ${ROOM_CODE} (no session needed)`);
    const { ok, status, body } = await api('GET /api/rooms/code/[code]', `/api/rooms/code/${ROOM_CODE}`);
    if (!ok) fatal(`Failed to load room ${ROOM_CODE}: HTTP ${status} ${JSON.stringify(body)}`);
    room = body.room;
    hostUserId = room.host_id;
  } else {
    if (!SESSION_COOKIE) {
      fatal(
        'Room creation requires a signed-in Google session.\n' +
          'Set SESSION_COOKIE to the NextAuth cookie of a signed-in host, e.g.\n' +
          '  SESSION_COOKIE="__Secure-next-auth.session-token=eyJ..." node scripts/load-test-sse.mjs\n' +
          'Or reuse an existing room with ROOM_CODE=ABC123 (no cookie needed).'
      );
    }
    console.log('\n[setup] Creating load-test room as signed-in host...');
    const { ok, status, body } = await api('POST /api/rooms/create', '/api/rooms/create', {
      method: 'POST',
      headers: { Cookie: SESSION_COOKIE },
      body: JSON.stringify({
        room_name: `Load Test ${new Date().toISOString()}`,
        host_display_name: 'LoadTestHost',
        queue_mode: 'fifo',
        approval_mode: 'auto',
      }),
    });
    if (!ok) {
      fatal(
        `Room creation failed: HTTP ${status} ${JSON.stringify(body)}` +
          (status === 401 ? ' — SESSION_COOKIE is missing/expired.' : '')
      );
    }
    room = body.room;
    hostUserId = body.user.id;
  }
  console.log(`[setup] Room: ${room.room_code} (${room.id})  host=${hostUserId}  approval_mode=${room.approval_mode}`);

  // -------------------------------------------------------------------------
  // 2. Join users.
  // NOTE: distinct users are impossible headlessly (join requires a Google
  // session per user). With a cookie we hammer /join CONNECTIONS times as the
  // same user to exercise the endpoint; without one we skip.
  // -------------------------------------------------------------------------
  if (SESSION_COOKIE && !READ_ONLY) {
    console.log(`\n[join] Calling /api/rooms/join ${CONNECTIONS}x with host session (same user — see auth note in header)`);
    let joinOk = 0;
    const joinBatch = [];
    for (let i = 0; i < CONNECTIONS; i++) {
      joinBatch.push(
        api('POST /api/rooms/join', '/api/rooms/join', {
          method: 'POST',
          headers: { Cookie: SESSION_COOKIE },
          body: JSON.stringify({ room_code: room.room_code, display_name: `LoadUser ${i + 1}` }),
        }).then((r) => {
          if (r.ok) joinOk += 1;
        })
      );
    }
    await Promise.all(joinBatch);
    console.log(`[join] ${joinOk}/${CONNECTIONS} join calls succeeded`);
  } else {
    console.log('\n[join] Skipped (no SESSION_COOKIE; cannot join users headlessly)');
  }

  // Approval flow: our created rooms use approval_mode 'auto'. If a reused
  // room requires approval, approve any pending users as host (no auth
  // required by the endpoint beyond host_id).
  if (room.approval_mode === 'approval') {
    const { ok, body } = await api(
      'GET /api/rooms/[roomId]/pending-users',
      `/api/rooms/${room.id}/pending-users`
    );
    const pending = ok && Array.isArray(body?.pending) ? body.pending : [];
    if (pending.length) {
      console.log(`[join] Approving ${pending.length} pending user(s) as host...`);
      await Promise.all(
        pending.map((p) =>
          api('POST /api/rooms/[roomId]/approve-user', `/api/rooms/${room.id}/approve-user`, {
            method: 'POST',
            body: JSON.stringify({ user_id: p.user_id, host_id: hostUserId }),
          })
        )
      );
    }
  }

  // -------------------------------------------------------------------------
  // 3. Open SSE connections
  // -------------------------------------------------------------------------
  console.log(`\n[sse] Opening ${CONNECTIONS} SSE connections...`);
  for (let i = 0; i < CONNECTIONS; i++) openSseConnection(i, room.id);
  // Give them a moment to connect and receive 'ready'
  await sleep(3000);
  const connectedCount = sseConns.filter((c) => c.connected).length;
  const readyCount = sseConns.filter((c) => c.ready).length;
  console.log(`[sse] connected=${connectedCount}/${CONNECTIONS}  ready=${readyCount}/${CONNECTIONS}`);
  if (connectedCount === 0) fatal('No SSE connections could be established.');

  // -------------------------------------------------------------------------
  // 4. Add songs (explicit title skips the oembed fetch; unique fake videoIds
  // avoid the 409 duplicate check). Added as host user — add-youtube trusts
  // user_id and distinct headless users don't exist (see auth note).
  // -------------------------------------------------------------------------
  const addedItemIds = []; // tracked for cleanup
  const deliveryLatencies = [];
  let deliveryTimeouts = 0;
  let actionOk = 0;
  let actionFail = 0;

  if (READ_ONLY) {
    console.log('\n[queue] READ_ONLY=1 — skipping song adds and reorder burst (no mutations)');
    // Hold the connections open for a bit so sustained SSE load is visible
    await sleep(5000);
  } else {
  console.log(`\n[queue] Adding ${SONGS} YouTube items...`);
  let addOk = 0;
  const addResults = await Promise.all(
    Array.from({ length: SONGS }, (_, i) =>
      api('POST /api/queue/add-youtube', '/api/queue/add-youtube', {
        method: 'POST',
        body: JSON.stringify({
          room_id: room.id,
          user_id: hostUserId,
          user_name: `LoadUser ${(i % CONNECTIONS) + 1}`,
          youtube_url: `https://www.youtube.com/watch?v=${fakeVideoId(i)}`,
          title: `Load Test Song ${i + 1}`,
        }),
      })
    )
  );
  for (const r of addResults) {
    if (r.ok) {
      addOk += 1;
      const id = r.body?.queue_item?.id || r.body?.queueItem?.id || r.body?.item?.id || r.body?.id;
      if (id) addedItemIds.push(id);
    }
  }
  console.log(`[queue] ${addOk}/${SONGS} songs added (first song may auto-start as 'playing')`);
  if (addOk === 0) fatal('Could not add any songs — nothing to reorder.');

  await sleep(2000);

  // Snapshot pending queue; maintain a local ordered model so each burst
  // action targets a valid item (avoids no-op 'top' / boundary 'up'/'down').
  const stateRes = await api('GET /api/rooms/[roomId]/state', `/api/rooms/${room.id}/state`);
  if (!stateRes.ok) fatal(`Failed to fetch room state: HTTP ${stateRes.status}`);
  let order = (stateRes.body.queue || []).map((q) => q.id);
  console.log(`[queue] ${order.length} pending items in queue`);
  if (order.length < 2) fatal('Need at least 2 pending items for reorder burst.');

  // -------------------------------------------------------------------------
  // 5. Burst: ACTIONS host reorders over ~15s, measuring SSE delivery latency
  // -------------------------------------------------------------------------
  console.log(`\n[burst] Firing ${ACTIONS} host reorder actions over ~${BURST_WINDOW_MS / 1000}s...`);
  const interval = BURST_WINDOW_MS / ACTIONS;
  const pendingMeasurements = [];

  const randIdx = (min, maxExcl) => min + Math.floor(Math.random() * (maxExcl - min));

  for (let a = 0; a < ACTIONS; a++) {
    const direction = a % 3 === 0 ? 'top' : a % 3 === 1 ? 'up' : 'down';
    let idx;
    if (direction === 'down') idx = randIdx(0, order.length - 1);
    else idx = randIdx(1, order.length); // 'up'/'top' need index > 0
    const itemId = order[idx];

    const t0 = performance.now();
    const waits = sseConns
      .filter((c) => c.connected && !c.dropped)
      .map((c) => waitForRoomEvent(c, t0));

    const actionPromise = api(
      'PATCH /api/queue/item/[id]/reorder',
      `/api/queue/item/${itemId}/reorder`,
      {
        method: 'PATCH',
        body: JSON.stringify({ direction, user_id: hostUserId, room_id: room.id }),
      }
    ).then((r) => {
      if (r.ok) {
        actionOk += 1;
        // Update local order model
        if (direction === 'top') {
          order.splice(idx, 1);
          order.unshift(itemId);
        } else {
          const j = direction === 'up' ? idx - 1 : idx + 1;
          [order[idx], order[j]] = [order[j], order[idx]];
        }
      } else {
        actionFail += 1;
        // No event is coming for this action — cancel its waiters
        cancelAllWaiters();
      }
      return r;
    });

    pendingMeasurements.push(
      Promise.all(waits).then((latencies) => {
        for (const l of latencies) {
          if (l == null) deliveryTimeouts += 1;
          else deliveryLatencies.push(l);
        }
      })
    );
    pendingMeasurements.push(actionPromise);

    await sleep(interval);
  }

  await Promise.all(pendingMeasurements);
  console.log(`[burst] actions ok=${actionOk} failed=${actionFail}  latency samples=${deliveryLatencies.length}  waiter timeouts/cancels=${deliveryTimeouts}`);
  } // end !READ_ONLY

  // -------------------------------------------------------------------------
  // 6. Parallel /state fetches
  // -------------------------------------------------------------------------
  console.log(`\n[state] Firing ${CONNECTIONS} parallel GET /state...`);
  const stateLatencies = [];
  await Promise.all(
    Array.from({ length: CONNECTIONS }, async () => {
      const t0 = performance.now();
      const r = await api('GET /api/rooms/[roomId]/state', `/api/rooms/${room.id}/state`);
      if (r.ok) stateLatencies.push(performance.now() - t0);
    })
  );

  // -------------------------------------------------------------------------
  // 7. Summary
  // -------------------------------------------------------------------------
  const stillAlive = sseConns.filter((c) => c.connected && !c.dropped).length;
  const droppedConns = sseConns.filter((c) => c.dropped).length;
  const neverConnected = sseConns.filter((c) => !c.connected).length;

  console.log('\n' + '='.repeat(64));
  console.log('SUMMARY');
  console.log('='.repeat(64));
  console.log(`  SSE connections: ${connectedCount}/${CONNECTIONS} connected (ready: ${readyCount}), ` +
    `${stillAlive} alive at end, ${droppedConns} dropped, ${neverConnected} never connected`);
  summarize('SSE event delivery', deliveryLatencies);
  console.log(`  SSE delivery timeouts/cancelled waits: ${deliveryTimeouts}`);
  summarize('GET /state latency', stateLatencies);
  console.log(`  Reorder actions: ${actionOk} ok, ${actionFail} failed`);
  if (httpErrors.size === 0) {
    console.log('  HTTP errors: none');
  } else {
    console.log('  HTTP errors:');
    for (const [endpoint, byStatus] of httpErrors) {
      for (const [status, count] of byStatus) {
        console.log(`    ${endpoint}: ${count}x HTTP ${status}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 8. Cleanup
  // -------------------------------------------------------------------------
  console.log('\n[cleanup] Closing SSE streams...');
  for (const c of sseConns) c.controller.abort();

  // Remove every song this run added (host can delete any pending item).
  // A song that auto-started as 'playing' cannot be deleted via API — logged.
  if (addedItemIds.length) {
    console.log(`[cleanup] Deleting ${addedItemIds.length} added queue item(s)...`);
    let delOk = 0;
    let delPlaying = 0;
    await Promise.all(
      addedItemIds.map(async (id) => {
        const r = await api(
          'DELETE /api/queue/item/[id]',
          `/api/queue/item/${id}?room_id=${room.id}&user_id=${hostUserId}`,
          { method: 'DELETE' }
        );
        if (r.ok) delOk += 1;
        else if (r.status === 400) delPlaying += 1; // playing/completed — cannot delete
      })
    );
    console.log(
      `[cleanup] Deleted ${delOk}/${addedItemIds.length}` +
        (delPlaying ? ` (${delPlaying} skipped — playing/completed; use Next on the TV or let the room expire)` : '')
    );
  }
  // No close/deactivate endpoint exists under /api/rooms/ — rooms auto-expire.
  console.log(`[cleanup] Room ${room.room_code} expires automatically in 24h.`);

  clearTimeout(watchdog);
  const hadErrors = httpErrors.size > 0;
  console.log(`\nDone${hadErrors ? ' (with HTTP errors — see summary)' : ''}.`);
  process.exit(0);
}

main().catch((err) => fatal('Unhandled error', err));
