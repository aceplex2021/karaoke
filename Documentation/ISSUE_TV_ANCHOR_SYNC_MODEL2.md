# Issue: Model 2 — Anchor-based multi-TV sync (shared server clock)

**Date:** 2026-12-01
**Status:** Implemented — ready for device test
**Rollback:** tag `checkpoint-before-anchor-sync-model2`

## 1. Current Behavior (chase model)
Primary broadcasts `{t, wallMs}` playhead snapshots; secondaries measure gap after the fact,
extrapolate from mixed clocks (primary wall, server wall, local wall), and seek to close it.
Multiple resyncs accumulate error; secondary can sit up to +50ms ahead (symmetric lock window);
lock seeks can fire while the player is still buffering.

## 2. Expected Behavior (goals)
- Song start: secondary locks to the shared timeline; **never ahead of main**; ≤100ms behind.
- After lock: secondaries free-run with **zero required network traffic** — they conform to a
  local computation, not to broadcast freshness.
- Correction only when outside band: ahead at all, or behind >400ms.
- Pause: all displays freeze on the identical frame. Resume: all displays resume simultaneously
  (scheduled resume).
- Late-joining secondary locks from the persisted anchor with one fetch + one seek.

## 3. Design

### 3.1 Core concept
A song's timeline is anchored to the **server clock**:

```
position_now_seconds = anchor.t + (serverNow_ms − anchor.anchorServerMs) / 1000   // when playing
position_now_seconds = anchor.t                                                   // when paused
```

Every display (primary included) conforms to this formula locally. The primary's job is to keep
the anchor truthful (re-anchor when it stalls/pauses/seeks). Secondaries never chase the primary;
they match the schedule.

### 3.2 Anchor payload (replaces playhead payload; same transport)
```ts
type AnchorPayload = {
  entryId: string;
  t: number;              // song seconds at the anchor point
  anchorServerMs: number; // SERVER clock ms at which position was/will be `t` (server-stamped on POST)
  paused: boolean;        // true → position frozen at t
  seed?: boolean;         // written by advance route before primary actually starts; provisional
};
```
- Wire route stays `/api/realtime/playhead` (POST/GET/DELETE), SSE event stays `playhead`,
  DB column stays `kara_rooms.tv_playhead`. Only the payload semantics change.
- **Server stamps `anchorServerMs: Date.now()` on POST arrival.** Client never sends wall time.
  (One-way POST latency makes the anchor read slightly late → secondaries land slightly behind
  main — the safe direction.)
- Newest `anchorServerMs` wins. Receivers ignore an anchor older than the one they hold
  **unless** `entryId` differs.
- **Anchors do not go stale.** Delete all age/staleness/extrapolation logic (GET extrapolation
  block, `PLAYHEAD_STALE_MS` handling, ancient-packet null at 180s, "Bootstrapping from stale",
  "Stale seed" paths). Entry mismatch + room state governs validity.

### 3.3 Clock offset (client ↔ server)
New endpoint: `GET /api/realtime/clock` → `{ serverMs: Date.now() }` (force-dynamic, no store).

Client helper in `src/lib/realtime-client.ts`:
```ts
// Ping 4 times; for each: t0=Date.now(), fetch, t1=Date.now();
// sample offset = serverMs − (t0+t1)/2 ; keep the sample with the smallest RTT.
// Export: syncServerClock(): Promise<void>  (call on TV page mount; refresh every 5 min)
//         serverNow(): number               (Date.now() + bestOffset; 0 offset until first sync)
```
Both primary and secondary call `syncServerClock()` on mount. Pings run in parallel with player
init; do not block rendering.

### 3.4 Primary behavior (tv/page.tsx)
Constants:
```
ANCHOR_HEARTBEAT_MS   = 30000   // re-post anchor even when on-schedule (late joiners / server restart)
PRIMARY_SELF_CHECK_MS = 2000    // compare own player vs schedule
REANCHOR_DRIFT_SEC    = 0.25    // own drift beyond this → re-anchor
RESUME_DELAY_MS       = 400     // scheduled-resume lead time
```
1. **Song start:** when its player actually starts playing a new entry (first time t advances),
   POST anchor `{entryId, t: current, paused: false}`.
2. **Self-check every 2s:** `expected = anchor.t + (serverNow − anchorServerMs)/1000`;
   if `|local.t − expected| > REANCHOR_DRIFT_SEC` (buffer stall, manual seek), POST a fresh anchor
   at current position. Keep local copy of last posted anchor (with server stamp estimated as
   `serverNow()` at POST; close enough for self-check).
3. **Heartbeat:** POST anchor every 30s regardless (throttled persist already exists server-side).
4. **Pause:** POST `{paused: true, t: currentPosition}`; pause locally immediately.
5. **Resume (scheduled):** compute `resumeAtServerMs = serverNow() + RESUME_DELAY_MS`; POST
   `{paused: false, t: pausedT}` with body field `resumeAtServerMs`; **server uses
   `anchorServerMs = resumeAtServerMs` when provided and it is within [now−1000, now+5000]**
   (clamp otherwise). Primary holds its own player paused until `serverNow() ≥ resumeAtServerMs`,
   then plays. Secondaries receive the anchor and likewise wait until that server time.
6. Remove the burst machinery (`PRIMARY_BURST_MS`, `PRIMARY_BURST_POST_MIN_MS`,
   `PRIMARY_SPARSE_POST_MIN_MS`, burst effect) — the anchor model does not need it.
   `publishPrimaryPlayhead` becomes `publishAnchor(reason)` gated only by "player ready & entry set".

### 3.5 Secondary behavior (tv/page.tsx)
Constants:
```
CONFORM_TICK_MS       = 1000    // local-only check; no network
TRAIL_TARGET_SEC      = 0.07    // aim: 70ms behind main
NEVER_AHEAD_EPS_SEC   = 0.02    // local.t − expected > −0.02 counts as "ahead" → correct
LAG_LIMIT_SEC         = 0.40    // behind more than this → correct
LOCK_OK_MIN_SEC       = 0.02    // lock success: behind by 20…100ms
LOCK_OK_MAX_SEC       = 0.10
MAX_LOCK_SEEKS        = 3
LOCK_SEEK_SPACING_MS  = 1200
FREERUN_SEEK_COOLDOWN_MS = 3500 // let YT settle after a free-run seek
SEEK_COMP_INIT_SEC    = 0.35    // initial YouTube seek-latency estimate
SEEK_COMP_MIN_SEC     = 0.0
SEEK_COMP_MAX_SEC     = 1.5
SEEK_COMP_ALPHA       = 0.5     // EMA weight for new measurement
ANCHOR_POLL_MS        = 20000   // backup poll for missed SSE
```
1. **Anchor intake** (SSE handler + poll + late-join fetch): validate entryId (same rules as now:
   match current song, or room `current_entry_id` while unsynced). Keep newest by
   `anchorServerMs`. Store in `anchorRef`. On entry change: reset lock state (as now).
2. **Conform tick (every 1s, local only):**
   - `expected = anchor.paused ? anchor.t : anchor.t + (serverNow() − anchor.anchorServerMs)/1000`
   - If `anchor.paused`: ensure player paused; if `|local.t − anchor.t| > 0.05` seek to `anchor.t`
     (paused seek = frame-exact, free).
   - If playing and `serverNow() < anchor.anchorServerMs` (scheduled resume pending): keep paused
     at `anchor.t`; start playing when the time arrives.
   - Else compute `ahead = local.t − expected` (negative = behind).
     - **Skip entirely while `state === 3` (buffering) — including during lock phase.**
     - In lock phase: if `−LOCK_OK_MAX ≤ ahead ≤ −LOCK_OK_MIN` → lock OK, exit lock phase, log
       `[tv] Anchor lock OK {errMs}`. Else if seeks remain and spacing elapsed → corrective seek.
       After `MAX_LOCK_SEEKS`, exit lock phase with warning (free-run will catch >400ms lag).
     - Free-run: correct only if `ahead > −NEVER_AHEAD_EPS` (ahead/too close) or
       `ahead < −LAG_LIMIT_SEC`.
3. **Seek with latency compensation:** target
   `seekTo(expectedAtNow + seekComp − TRAIL_TARGET)` where `seekComp` is the adaptive estimate.
   After the player returns to playing (first conform tick with state 1 after a seek), measure
   `ahead`; the ideal is `−TRAIL_TARGET`; update
   `seekComp = clamp(seekComp + ALPHA · (−TRAIL_TARGET − ahead), MIN, MAX)`.
   Persist nothing; per-session estimate is fine.
4. **Seed anchors** (`seed: true` from advance route): valid starting anchor (song starts ~t=0 at
   advance time) but provisional — play from computed position, stay in lock phase until a
   non-seed anchor arrives (primary posts one when it actually starts). Never let a seed anchor
   with `t≈0` yank a player that is >2s in (keep the yank-to-zero guard).
5. **Pause/resume:** handled by conform tick cases above — no separate play/pause packet logic.
   Keep the "only toggle play/pause when state differs" discipline (Smart TV stress).
6. **Delete:** `driftTick` network pulls, `lockTick` 1s polling (conform tick is local; intake is
   SSE + 20s poll), `applyFollowerPlayhead`'s age extrapolation, `awaitingLiveLock` seed-staleness
   branches. The lock-verify `setTimeout` is replaced by the conform tick measuring after seeks.

### 3.6 Server changes
- `playhead/route.ts` POST: accept `{roomId, entryId, t, paused, seed?, resumeAtServerMs?}`;
  build payload with `anchorServerMs = clamp(resumeAtServerMs, now−1000, now+5000) ?? Date.now()`;
  publish + throttled persist (unchanged mechanics).
- `playhead/route.ts` GET: return stored anchor verbatim. **Delete the extrapolation block and
  the 180s ancient-null rule.**
- `advance/route.ts`: seed anchor becomes
  `{entryId, t: 0, paused: false, anchorServerMs: Date.now(), seed: true}` (field rename only).
- New `clock/route.ts` as §3.3.
- `realtime-hub.ts`: no changes (payload is opaque).
- `realtime-client.ts`: update types (`wallMs` → `anchorServerMs`), add `syncServerClock`/
  `serverNow`, `postPlayhead` sends `{roomId, entryId, t, paused, resumeAtServerMs?}` (no wallMs).

## 4. Dependencies & Risk
- Files: `src/app/tv/page.tsx`, `src/app/api/realtime/playhead/route.ts`,
  `src/app/api/realtime/clock/route.ts` (new), `src/app/api/rooms/[roomId]/advance/route.ts`,
  `src/lib/realtime-client.ts`.
- Could break: secondary Syncing exit on song change (medium — covered by seed anchor + lock
  phase); primary Samsung stability (low — fewer timers/POSTs than before); pause behavior
  (medium — new scheduled resume path).
- Rollback: `git reset --hard checkpoint-before-anchor-sync-model2`.

## 5. Test Plan
- [ ] `npx tsc --noEmit` and `npm run build` pass.
- [ ] Song start: secondary logs `Anchor lock OK` with errMs in [−100, −20]; ≤3 lock seeks.
- [ ] Mid-song 3 min: conform ticks silent; no network pulls besides 20s poll; no seeks.
- [ ] Secondary never ahead: `ahead` never > −0.02 without immediate correction.
- [ ] Pause on primary: all secondaries freeze within ~300ms on identical frame (paused seek).
- [ ] Resume: all displays resume together (~400ms scheduled delay).
- [ ] Late join mid-song: one fetch + one/two seeks → locked; others undisturbed.
- [ ] Refresh secondary mid-song: re-locks from persisted anchor (no stuck Syncing).
- [ ] Song advance: seed anchor starts secondary; primary live anchor refines lock.
