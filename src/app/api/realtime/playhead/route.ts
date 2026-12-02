import { NextRequest, NextResponse } from 'next/server';
import {
  clearPlayhead,
  getLastPlayhead,
  publishPlayhead,
} from '@/server/lib/realtime-hub';
import { query, useLocalPg } from '@/server/lib/db';
import { supabaseAdmin } from '@/server/lib/supabase';

export const dynamic = 'force-dynamic';

type AnchorPayload = {
  entryId?: string;
  t: number;              // song seconds at the anchor point
  anchorServerMs: number; // SERVER clock ms at which position was/will be `t`
  paused: boolean;        // true → position frozen at t
  seed?: boolean;         // written by advance route before primary actually starts
  hostControl?: boolean;  // host phone remote — primary must apply
};

let columnEnsured = false;
/** Throttle DB writes so primary Smart TVs are not blocked by Postgres every tick. */
const lastDbPersistAt = new Map<string, number>();
const lastDbEntryId = new Map<string, string | undefined>();
const DB_PERSIST_MIN_MS = 5000;
/** Heartbeat is 30s — keep memory packet usable between heartbeats without DB SELECT */
const MEMORY_FRESH_MS = 45000;

/** Idempotent: secondaries stuck on Syncing if this column was never migrated. */
async function ensureTvPlayheadColumn() {
  if (columnEnsured || !useLocalPg) return;
  try {
    await query(
      `ALTER TABLE kara_rooms ADD COLUMN IF NOT EXISTS tv_playhead JSONB`
    );
    columnEnsured = true;
  } catch (err) {
    console.warn('[playhead] ensure column failed', err);
  }
}

async function persistPlayhead(roomId: string, payload: AnchorPayload) {
  await ensureTvPlayheadColumn();
  try {
    if (useLocalPg) {
      await query(`UPDATE kara_rooms SET tv_playhead = $2::jsonb WHERE id = $1::uuid`, [
        roomId,
        JSON.stringify(payload),
      ]);
      return;
    }
    const { error } = await supabaseAdmin
      .from('kara_rooms')
      .update({ tv_playhead: payload })
      .eq('id', roomId);
    if (error) console.warn('[playhead] persist failed', error.message);
  } catch (err) {
    console.warn('[playhead] persist failed', err);
  }
}

function schedulePersist(roomId: string, payload: AnchorPayload) {
  const now = Date.now();
  const lastAt = lastDbPersistAt.get(roomId) ?? 0;
  const entryChanged = lastDbEntryId.get(roomId) !== payload.entryId;
  if (!entryChanged && now - lastAt < DB_PERSIST_MIN_MS) return;
  lastDbPersistAt.set(roomId, now);
  lastDbEntryId.set(roomId, payload.entryId);
  void persistPlayhead(roomId, payload);
}

async function clearPlayheadDb(roomId: string) {
  await ensureTvPlayheadColumn();
  lastDbPersistAt.delete(roomId);
  lastDbEntryId.delete(roomId);
  try {
    if (useLocalPg) {
      await query(`UPDATE kara_rooms SET tv_playhead = NULL WHERE id = $1::uuid`, [roomId]);
      return;
    }
    await supabaseAdmin.from('kara_rooms').update({ tv_playhead: null }).eq('id', roomId);
  } catch (err) {
    console.warn('[playhead] clear failed', err);
  }
}

async function loadPlayheadFromDb(roomId: string): Promise<AnchorPayload | null> {
  await ensureTvPlayheadColumn();
  try {
    if (useLocalPg) {
      const { rows } = await query<{ tv_playhead: AnchorPayload | null }>(
        `SELECT tv_playhead FROM kara_rooms WHERE id = $1::uuid`,
        [roomId]
      );
      const p = rows[0]?.tv_playhead;
      if (!p || typeof p.t !== 'number') return null;
      return p;
    }
    const { data, error } = await supabaseAdmin
      .from('kara_rooms')
      .select('tv_playhead')
      .eq('id', roomId)
      .maybeSingle();
    if (error) {
      console.warn('[playhead] load failed', error.message);
      return null;
    }
    const p = data?.tv_playhead as AnchorPayload | null;
    if (!p || typeof p.t !== 'number') return null;
    return p;
  } catch (err) {
    console.warn('[playhead] load failed', err);
    return null;
  }
}

/**
 * GET /api/realtime/playhead?roomId=...
 * Prefer fresh in-memory anchor (SSE worker); DB only when memory is missing/old.
 * Returns the stored anchor verbatim — anchors do not go stale; receivers compute
 * position from the shared server clock.
 */
export async function GET(request: NextRequest) {
  const roomId = request.nextUrl.searchParams.get('roomId');
  if (!roomId) {
    return NextResponse.json({ error: 'roomId required' }, { status: 400 });
  }

  let payload = getLastPlayhead(roomId) as AnchorPayload | null;
  const memAge =
    payload && typeof payload.anchorServerMs === 'number'
      ? Date.now() - payload.anchorServerMs
      : Number.POSITIVE_INFINITY;

  // Avoid SELECT on every secondary poll when this worker already has a fresh packet
  if (!payload || memAge > MEMORY_FRESH_MS) {
    const fromDb = await loadPlayheadFromDb(roomId);
    if (fromDb) {
      if (
        !payload ||
        (typeof fromDb.anchorServerMs === 'number' &&
          typeof payload.anchorServerMs === 'number' &&
          fromDb.anchorServerMs > payload.anchorServerMs)
      ) {
        payload = fromDb;
        publishPlayhead(roomId, payload as unknown as Record<string, unknown>);
      }
    }
  }

  return NextResponse.json({ ok: true, playhead: payload });
}

/**
 * POST /api/realtime/playhead
 * Memory + SSE immediately (keeps primary TV responsive); DB persist throttled + async.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const roomId = body.roomId || body.room_id;
    if (!roomId || typeof body.t !== 'number') {
      return NextResponse.json(
        { error: 'roomId and t (seconds) required' },
        { status: 400 }
      );
    }

    // Server stamps the anchor clock. Scheduled resume may provide a near-future
    // anchorServerMs; clamp it to [now−1000, now+5000].
    const now = Date.now();
    const resumeAtServerMs =
      typeof body.resumeAtServerMs === 'number' ? body.resumeAtServerMs : null;
    const anchorServerMs =
      resumeAtServerMs != null
        ? Math.min(Math.max(resumeAtServerMs, now - 1000), now + 5000)
        : now;

    const payload: AnchorPayload = {
      entryId: body.entryId || body.entry_id,
      t: body.t,
      paused: Boolean(body.paused),
      anchorServerMs,
      seed: body.seed === true ? true : undefined,
      hostControl: body.hostControl === true ? true : undefined,
    };

    publishPlayhead(String(roomId), payload as unknown as Record<string, unknown>);
    schedulePersist(String(roomId), payload);

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Bad request' },
      { status: 400 }
    );
  }
}

/** DELETE — clear playhead (song advance). */
export async function DELETE(request: NextRequest) {
  const roomId = request.nextUrl.searchParams.get('roomId');
  if (!roomId) {
    return NextResponse.json({ error: 'roomId required' }, { status: 400 });
  }
  clearPlayhead(roomId);
  await clearPlayheadDb(roomId);
  return NextResponse.json({ ok: true });
}
