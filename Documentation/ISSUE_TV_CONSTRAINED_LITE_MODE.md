# Issue: Old Smart TV browsers (LG webOS) crash every 2-3 songs — add "TV Lite" degradation + crash watchdog

**Date:** 2026-12-03
**Status:** Implemented — pending verify/commit
**Reporter:** User (room 369QCQ test, 7-year-old LG webOS TV, crashed every 2-3 songs)

## Problem

A 7-year-old LG webOS TV running the TV display page (`/tv`) crashes every 2-3 songs.
Server logs are clean (0 errors in 24h) — the crash is client-side browser memory/paint
pressure, same class as the earlier Samsung Tizen crash (already fixed via YT player
reuse, sparse anchors, SSE debounce). Remaining accumulating pressure:

1. Full-page React re-renders ~1×/s from `setCurrentTime`/`setDuration` (even on
   secondaries, which render no transport bar).
2. Flying marquee banners (green Up Next infinite + blue intro 3×) — 100vw-wide
   gradient pills with large box-shadows, repainted every frame on old compositors.
3. Song-change burst (state refresh + `loadVideoById` + secondary conform seeks)
   coinciding with intro banner animation start.
4. ~80 `console.log` calls across `tv/page.tsx` + `YouTubePlayer.tsx`.
5. 500ms YouTube IFrame API polling.

`isConstrainedTvBrowser()` (`src/lib/utils.ts`) already detects Tizen/webOS/Sony
BRAVIA/Fire TV/etc. but is only used for one SSE debounce value (`tv/page.tsx` ~1100).

## Fix (approved by user 2026-12-03)

All degradations gated on `isConstrainedTvBrowser()`; modern browsers unchanged;
phone room page untouched.

1. **Static banners on constrained TVs** — replace both flying marquees with a
   static, non-animated pill (no box-shadow, solid background, centered at same
   top position). Same text content. Intro variant auto-hides after ~8s via
   setTimeout (replaces `onAnimationEnd`). Modern browsers keep marquees as-is.
2. **No per-second state updates on secondaries** — in the TV page time-update
   paths, when NOT primary, write time/duration to refs only (skip
   `setCurrentTime`/`setDuration`). Primary keeps state updates (transport bar).
   Sync logic (anchors/conform) must be untouched — it already uses refs/player
   APIs, not these state values.
3. **Silence console.log on constrained TVs** — tiny module-level guard on the TV
   page (and a prop/flag for YouTubePlayer) that no-ops verbose logs on
   constrained UAs; keep `console.warn`/`console.error` everywhere.
4. **YT poll 1000ms on constrained TVs** — `YouTubePlayer.tsx` progress interval
   500ms → 1000ms when constrained.
5. **Stall watchdog (constrained TVs only)** — every 5s check: if a song should be
   playing (`isPlaying`, not paused, not needsUserInteraction) and the player time
   ref hasn't advanced in >20s, do a one-shot `window.location.reload()` (guard
   with sessionStorage timestamp so it reloads at most once per 2 minutes).
   Late-join sync already restores position after reload.

## Dependencies / risk map

- `tv/page.tsx` time-update handlers feed: transport bar (primary only),
  Up Next banner timing (uses `playerTimeRef` — ref, safe), self-check drift
  (refs, safe). Removing secondary setState must not break banner timing refs.
- Banner show/hide state logic (`showUpNextBanner`, `showIntroBanner`) stays
  identical; only the rendered node differs on constrained TVs.
- Watchdog must never fire while paused, during user-interaction gate, between
  songs (no currentSong), or on modern browsers.
- No API/server/schema changes. No changes to `room/[code]/page.tsx`.

## Test plan

- `npm run build` passes.
- Desktop browser (non-constrained UA): marquees still animate, transport bar
  updates, no watchdog — verify via browser test on prod/local.
- Constrained UA simulation (override UA with "Web0S"): static banners shown,
  no marquee elements, logs silenced, 1000ms poll.
- Regression: primary transport bar still shows live time; pause/resume and
  host remote pause still work (anchor paths untouched).

## Result

- Landed in `tv/page.tsx`, `YouTubePlayer.tsx`, `globals.css`.
- (1) Static Up Next / Now Playing pills when `constrainedTv`; marquees unchanged otherwise; intro auto-hides at 8s.
- (2) Secondary per-tick `setCurrentTime`/`setDuration` skipped; `playerTimeRef` still updated for banners/watchdog/sync.
- (3) `tvLog` / `ytLog` no-op verbose logs on constrained UAs; warn/error kept.
- (4) YT progress poll 1000ms on constrained, 500ms otherwise.
- (5) Stall watchdog: constrained only, 5s check, >20s frozen playhead while should-be-playing → reload once / 2 min; skips beforeunload prompt.
