# Issue: Per-display TV profile (full vs stable) by engine version — prevent old Smart TV crashes

**Date:** 2026-12-03
**Status:** Implemented
**Reporter:** User (old LG webOS crashed every 2-3 songs; new TVs handle the full build fine)

## Problem

Lite Mode (ISSUE_TV_CONSTRAINED_LITE_MODE.md) keys everything on a yes/no
`isConstrainedTvBrowser()` UA match. That has two flaws:

1. It treats ALL Smart TVs the same — a 2025 LG gets the same degraded UI as a
   2017 LG, even though new TVs (webOS 24+/Chromium 108+) handle the full build.
2. A **stable primary still runs heavy paths**: always-visible transport bar,
   per-second `setCurrentTime` full-page re-renders, mousemove title overlay,
   `backdropFilter: blur` on the Start overlay.

User decision: two explicit profiles, chosen by **engine version, not brand**:
- **full** — current experience (marquees, transport bar, 500ms poll, etc.)
- **stable** — minimum stable build for old TVs (any brand)

## Design (approved)

### Profile detection — `getTvProfile()` in `src/lib/utils.ts`

Platform-agnostic rule based on `Chrome/<major>` token in the UA:
- Chrome major **>= 108** → `full` (2024-class engine: webOS 24+, new Fire Stick,
  Google Streamer, new Tizen, desktop Chrome)
- Chrome major **< 108** → `stable`
- Smart TV UA with **no Chrome token** (WebKit-era webOS 1.x/2.x) → `stable`
- Non-TV desktop/laptop UA → `full` regardless of version check nuances
  (practically all desktop Chrome/Edge/Firefox are modern; Firefox/Safari have
  no Chrome token — must NOT be classified stable: only classify stable when a
  Smart TV token matches OR Chrome token exists and is < 108 on a TV-like UA.
  Simplest safe rule: if NOT `isConstrainedTvBrowser()` → full; else use Chrome
  major >= 108 → full, otherwise stable.)

Returns `{ profile: 'full' | 'stable', platform, engineMajor }` where platform is
one of `webos | tizen | firetv | googletv | sony | unknown-tv | desktop` (best
effort from UA tokens; used only for DB bookkeeping, not behavior).

Override order: URL `?profile=stable|full` > localStorage `tv_profile_override`
(set when URL param seen, so it sticks on reload) > detection.

### Behavior gates — `src/app/tv/page.tsx` (BOTH roles, primary and secondary)

Replace `constrainedTv` state with `tvProfile` state (`'full' | 'stable'`,
default `'full'` on server/first paint to avoid hydration mismatch).

Already-built lite gates switch from `constrainedTv` to `profile === 'stable'`:
- static banner pills instead of flying marquees (+ 8s intro hide timer)
- stall watchdog (reload on frozen playhead)
- SSE refresh debounce 900ms (vs 500ms full)

`tvLog`/`ytLog` + YT poll in `YouTubePlayer.tsx` currently call
`isConstrainedTvBrowser()` directly — switch to a shared `isStableTvProfile()`
helper (module-level, reads the same detection+override) so ALL gates agree:
- verbose logs silenced on stable (keep warn/error)
- YT progress poll 1000ms on stable, 500ms on full

NEW stable gates (close the "stable primary still heavy" hole):
- **No transport bar on stable primary** (`isPrimaryTV && currentSong` block):
  host still has remote pause/resume from phone; manual seek stays available on
  full primaries only.
- **No per-second time state updates on stable** (either role): skip
  `setCurrentTime`/`setDuration` in YT `onTimeUpdate` + HTML5 `handleTimeUpdate`
  when stable (refs `playerTimeRef`/`playerDurationRef` ALWAYS still updated —
  banners, watchdog, sync depend on them). Full primaries keep 1s-throttled
  updates exactly as today.
- **No mousemove title overlay on stable** (skip the `mousemove` listener /
  `setShowControls` path).
- **No `backdropFilter` blur on stable** (Start Playing overlay — flat rgba).

Sync/anchor logic (publishAnchor, applyAnchor, conform, self-check, heartbeat)
is UNTOUCHED — it runs on refs and player APIs, not on the gated UI state.

### DB persistence — `kara_tvs` table + register-tv

New table (migration via existing `/api/db-migrate` pattern or SQL in
`src/server/lib`):

```sql
CREATE TABLE IF NOT EXISTS kara_tvs (
  tv_id UUID PRIMARY KEY,
  profile TEXT NOT NULL,            -- 'full' | 'stable'
  platform TEXT,                    -- 'webos' | 'tizen' | ...
  engine_major INT,
  override BOOLEAN NOT NULL DEFAULT FALSE,  -- user forced via URL param
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

`register-tv` route: body gains optional `{ profile, platform, engine_major,
override }`; server upserts into `kara_tvs` (update engine/profile when changed
— firmware updates bump engines; keep override=true rows' profile unless the
new request is also an override). Response unchanged plus `profile` echo.
No host UI. No room-row changes. Registration still works if the new fields are
absent (older cached clients).

## Dependencies / risk map

- `constrainedTv` is referenced in: intro-banner timer effect, watchdog effect,
  banner JSX — all become `tvProfile === 'stable'`.
- `isConstrainedTvBrowser()` remains in utils (used by detection itself and the
  SSE debounce); debounce switches to profile check.
- Transport-bar removal on stable primary must not break `playbackLockRef`
  usage elsewhere or host remote pause (applyHostRemoteControl — independent).
- Skipping setCurrentTime on stable primary: `currentTime` state is used by
  transport bar (hidden on stable) and reset effects — safe. `playerTimeRef`
  must keep updating (watchdog + Up Next timing + primary tick).
- `handlePrimaryTick` / `handlePrimaryPlayStateChange` must still run on stable
  primaries (anchors!). Only the setState UI mirror is skipped.
- register-tv: new fields optional → no breaking change for clients.

## Test plan

- `npm run build` passes.
- UA spoof matrix (DevTools device emulation / UA override):
  - webOS Chrome/53 (2018 LG) → stable: static banners, no transport bar,
    1000ms poll, logs silent, watchdog armed.
  - webOS Chrome/120 (2025 LG) → full: marquees, transport bar, 500ms poll.
  - Tizen Chrome/76 → stable. Fire TV Silk Chrome/130 → full.
  - Desktop Chrome 131 → full. `?profile=stable` on desktop → stable (and
    sticks after reload via localStorage).
- register-tv POST with profile fields → row upserted in kara_tvs; POST without
  fields still registers fine.
- Regression: anchor sync between full primary + stable secondary; host remote
  pause/resume reaches stable primary; Up Next/intro static pills show on
  stable; room page untouched.

## Result

- Implemented by lower agent, verified by parent. `npm run build` passes.
- `getTvProfile()` / `isStableTvProfile()` in utils.ts; TV page gates on
  `tvProfile === 'stable'` (banners, watchdog, debounce, transport bar,
  per-tick state, mousemove overlay, blur); YouTubePlayer poll/logs use the
  shared helper; register-tv upserts `kara_tvs` (optional fields, override
  protected); table ensured on local PG, `database/kara_tvs.sql` for Supabase.
- Detection matrix verified via `scripts/verify-tv-profile.ts`: 13/13 PASS
  (webOS 53/87 → stable, webOS 108/120 → full, WebKit-era webOS → stable,
  Tizen 76 → stable, Fire TV Silk 130 → full, CrKey 132 → full, desktop
  Chrome/Firefox → full, URL overrides both directions + persistence).
- Sync/anchor logic untouched; room page untouched; full profile byte-identical
  to prior modern behavior.
