# Issue: TV Display Control — host only on room (phone) page

**Date:** 2026-12-01  
**Status:** Implemented  
**Files:** `src/app/room/[code]/page.tsx` only  
**Out of scope:** `src/app/tv/page.tsx` (TV Primary/Secondary badge — do not change)

## Problem
Room page “📺 TV Display Control” must be visible/usable only by the room host, not regular singers.

## Fix
- Derive host from live `room.host_id === user.id` (both IDs required), keep `isHost` in sync via `useEffect`.
- Gate the Display Control block on that check (belt-and-suspenders with existing join-time set).
- No TV page changes.
