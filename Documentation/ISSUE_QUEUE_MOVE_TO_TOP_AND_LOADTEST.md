# Issue: Host "Move to top" queue action + SSE load test

**Date:** 2026-12-01  
**Status:** Implemented (2026-12-01) — load test not yet executed  
**Rollback:** tag `checkpoint-before-move-to-top`  
**Files:** `src/server/lib/queue-order.ts`, `src/app/api/queue/item/[queueItemId]/reorder/route.ts`, `src/lib/api.ts`, `src/app/room/[code]/page.tsx`, new `scripts/load-test-sse.mjs`

## 1. Current Behavior
- Reorder is neighbor-swap only (`direction: 'up' | 'down'`). Moving a song from position 25 → 1 takes ~24 clicks, each with full SSE fan-out to every connected client.
- No load test exists; event this weekend expects ~30 singers (+TVs) in one room.

## 2. Expected Behavior
### A) Move to top (host-only)
- New `direction: 'top'` on `PATCH /api/queue/item/[id]/reorder`. **Host only** (403 otherwise) — a regular user must not jump the line.
- `moveQueueItemToTop` in `queue-order.ts`: set item `sort_key` just below current minimum among pending; inherit first item's `round_number` (RR badge consistency); then `renumberPendingPositions`.
- One mutation = one SSE fan-out (vs ~24).
- UI: in the host's queue view, every pending row gets a ⏫ "Move to top" button (disabled on index 0), next to existing ⬆️/⬇️. Non-host users: unchanged.

### B) Synthetic load test — 50 SSE connections
- `scripts/load-test-sse.mjs` (Node 18+, no deps), `BASE_URL` env (default `https://kara2.4voice.ai`):
  1. Create room, join ~50 users (handle approval flow if enabled).
  2. Open 50 SSE connections to `/api/realtime/stream?roomId=...`.
  3. Add ~20 YouTube queue items (pass explicit `title` to skip oembed; distinct videoIds).
  4. Burst phase: ~30 host reorder/move-to-top actions over ~15s.
  5. Measure: SSE event delivery latency per action (p50/p95/max across connections), `/state` fetch latency under fan-out load (50 parallel, p50/p95/max), HTTP errors, dropped SSE connections.
  6. Print summary table; deactivate/clean up test room at the end.

## 3. Out of scope
- User-facing (non-host) move-to-top
- Drag-and-drop reordering
- Server-side rate limiting

## 4. Test Plan
- [ ] Host sees ⏫ on all pending rows; clicking moves song to position 1 in one action
- [ ] Round-robin badges / sort order remain consistent after move-to-top
- [ ] Non-host gets 403 on `direction: 'top'`
- [ ] Up/down nudge still works (regression)
- [ ] `npx tsc --noEmit` passes
- [ ] Load test completes against production with no 5xx, SSE p95 reported

## 5. Approval
Approved by user 2026-12-01 ("proceed w/ move to top … then run synthetic load test of 50 SSE connections").
