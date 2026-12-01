# Issue: TV display UI — overlays, primary transport, singer intro banner

**Date:** 2026-12-01  
**Status:** Implemented  
**Rollback:** tag `checkpoint-before-tv-display-ui-overlays`  
**Files:** `src/app/tv/page.tsx`, `src/app/globals.css`  
**Do not touch:** Model 2 sync logic (anchor/conform/clock) except calling `publishAnchor('manual-seek')` after primary seeks.

## 1. Current Behavior
- Primary/Secondary audio dropdown sits **top-left** (`top: 1rem; left: 1rem`) and covers video art.
- QR / scan box sits **upper-left under the badge** (`top: ~3.75rem; left: 1rem`, QR size 60) and also covers art.
- Transport / progress UI exists only for **HTML5** primary when `showControls` — **YouTube (commercial) primary has no time/seek bar** for testing.
- Green **UP NEXT** flying banner runs in the last ~90s of a song. There is **no** intro banner when a new song starts.

## 2. Expected Behavior
1. **Primary/Secondary badge → top middle**  
   `position: absolute; top: 1rem; left: 50%; transform: translateX(-50%);`  
   Keep existing select behavior / styling; z-index stays below flying banners (≤1100).

2. **QR / scan box → a bit lower + smaller**  
   Keep left side. Suggested: `top: 6.5rem` (or ~104px), QR `size={48}` (was 60), slightly tighter padding/font. Still always visible. Do not move to right.

3. **Primary-only transport bar (main display only)**  
   - Show when `isPrimaryTV && currentSong` (YouTube **and** HTML5). Secondaries: **no** transport bar, no change.
   - Contents: play/pause, skip back ~10s, skip forward ~10s, scrubbable progress, `current / duration` text (`formatTime`).
   - Prefer always-visible slim bottom bar on primary for testing (or auto-show with existing `showControls` hover/tap — either OK if primary can always reach it; prefer **always visible on primary** while a song is loaded).
   - Seeking must drive YouTube via `youtubePlayerRef.seekTo(t)` / HTML5 `video.currentTime = t`, update local `currentTime`, then **`publishAnchor('manual-seek')`** so Model 2 secondaries re-lock. Do not add seek UI on secondaries.

4. **Singer intro flying banner (new song start)**  
   - When `currentSong.id` changes to a new playing entry, show a marquee **3 times only**, then hide.
   - Content: e.g. `NOW PLAYING` + song title + singer (`currentSong.user_name`).
   - Visual: same marquee pattern as Up Next (`kara-scroll-left`), but **distinct color** (not the green Up Next gradient — use a blue/cyan or gold pill) so it is clearly an intro.
   - CSS: reuse `kara-scroll-left`; new classes e.g. `.kara-intro-marquee` with `animation: kara-scroll-left 12s linear 3;` (iteration count **3**, not infinite). Hide on `onAnimationEnd` / after 3 passes.
   - Remount with `key={currentSong.id}` so each new song restarts the 3 passes.
   - Do not break Up Next (still last ~90s, green, infinite while visible).
   - If Up Next and intro could overlap in theory: intro only at song start; Up Next only near end — no conflict. Place intro track at same vertical band as Up Next (`top: 1.25rem`) or just below badge track.

## 3. Out of scope
- Sync/anchor algorithm changes  
- Secondary display UI changes (except badge/QR layout which is shared chrome)  
- Changing Up Next timing/color  

## 4. Test Plan
- [ ] Badge centered at top; does not sit in top-left over art  
- [ ] QR lower + smaller on left; room code still scannable  
- [ ] Primary YouTube: see time, scrub, ±10s, play/pause; secondary has no bar  
- [ ] Primary seek → secondaries stay in sync (anchor republish)  
- [ ] New song: intro banner flies exactly 3 times then gone  
- [ ] Near song end: green Up Next still works  
- [ ] `npx tsc --noEmit` passes  

## 5. Approval
Approved by user 2026-12-01 (display UI follow-up after Model 2 sync success).
