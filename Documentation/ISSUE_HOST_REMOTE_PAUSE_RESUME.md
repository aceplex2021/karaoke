# Issue: Host remote Pause/Resume on room (phone) page

**Date:** 2026-12-02  
**Status:** Implemented  
**Rollback:** tag `checkpoint-before-host-remote-pause`  
**Files:**  
- `src/app/api/rooms/[roomId]/playback/route.ts` (new)  
- `src/lib/api.ts`, `src/lib/realtime-client.ts`  
- `src/app/api/realtime/playhead/route.ts`  
- `src/app/tv/page.tsx` (primary honors `hostControl` playhead only)  
- `src/app/room/[code]/page.tsx` (host UI under Skip Current)

## Problem
Host can only pause/resume by tapping the primary TV transport bar. Need phone-page Pause/Resume under Skip Current (host only).

## Design
1. `POST /api/rooms/[roomId]/playback` `{ user_id, action: 'pause'|'resume' }` — host-only.  
   Builds anchor from last playhead (extrapolate `t` if playing), sets `hostControl: true`, publishes via existing playhead hub + persist.
2. Primary TV normally ignores playhead; **if `hostControl`**, apply pause or scheduled resume locally (same Model 2 resume delay as on-TV pause).
3. Secondaries already conform to paused/resume anchors — no special case beyond receiving the new packet.
4. Room UI: host-only Pause/Resume under Skip Current, stacked full-width under the song title (phones were clipping the side column). Label toggles from `tv_playhead.paused` + optimistic update.

## Out of scope
- Singer-facing pause  
- Changing Skip Current / display control  
- Secondary TV UI transport bar
