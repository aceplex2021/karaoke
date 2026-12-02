import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/server/lib/supabase';
import { getLastPlayhead, publishPlayhead } from '@/server/lib/realtime-hub';
import { query, useLocalPg } from '@/server/lib/db';

export const dynamic = 'force-dynamic';

/** Match TV primary scheduled-resume lead time (Model 2). */
const RESUME_DELAY_MS = 400;

type StoredAnchor = {
  entryId?: string;
  t: number;
  paused?: boolean;
  anchorServerMs?: number;
  seed?: boolean;
  hostControl?: boolean;
};

async function loadPlayheadFromDb(roomId: string): Promise<StoredAnchor | null> {
  try {
    if (useLocalPg) {
      const { rows } = await query<{ tv_playhead: StoredAnchor | null }>(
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
    if (error) return null;
    const p = data?.tv_playhead as StoredAnchor | null;
    if (!p || typeof p.t !== 'number') return null;
    return p;
  } catch {
    return null;
  }
}

async function persistPlayhead(roomId: string, payload: StoredAnchor) {
  try {
    if (useLocalPg) {
      await query(`UPDATE kara_rooms SET tv_playhead = $2::jsonb WHERE id = $1::uuid`, [
        roomId,
        JSON.stringify(payload),
      ]);
      return;
    }
    await supabaseAdmin.from('kara_rooms').update({ tv_playhead: payload }).eq('id', roomId);
  } catch (err) {
    console.warn('[playback] persist failed', err);
  }
}

/**
 * POST /api/rooms/[roomId]/playback
 * Host-only remote pause/resume for the room's TVs (Model 2 hostControl anchor).
 * Body: { user_id, action: 'pause' | 'resume' }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { roomId: string } }
) {
  try {
    const roomId = params.roomId;
    const body = await request.json();
    const { user_id, action } = body as { user_id?: string; action?: string };

    if (!user_id || (action !== 'pause' && action !== 'resume')) {
      return NextResponse.json(
        { error: 'user_id and action ("pause"|"resume") required' },
        { status: 400 }
      );
    }

    const { data: room, error: roomError } = await supabaseAdmin
      .from('kara_rooms')
      .select('id, host_id, current_entry_id, tv_playhead')
      .eq('id', roomId)
      .single();

    if (roomError || !room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    if (room.host_id !== user_id) {
      return NextResponse.json({ error: 'Only host can pause/resume playback' }, { status: 403 });
    }

    if (!room.current_entry_id) {
      return NextResponse.json({ error: 'Nothing is currently playing' }, { status: 400 });
    }

    const now = Date.now();
    let last =
      (getLastPlayhead(roomId) as StoredAnchor | null) ||
      (room.tv_playhead as StoredAnchor | null) ||
      (await loadPlayheadFromDb(roomId));

    // Prefer memory if fresher than room row
    const mem = getLastPlayhead(roomId) as StoredAnchor | null;
    if (
      mem &&
      typeof mem.t === 'number' &&
      (!last ||
        (typeof mem.anchorServerMs === 'number' &&
          typeof last.anchorServerMs === 'number' &&
          mem.anchorServerMs >= (last.anchorServerMs || 0)))
    ) {
      last = mem;
    }

    const entryId =
      (last?.entryId && last.entryId === room.current_entry_id
        ? last.entryId
        : room.current_entry_id) || room.current_entry_id;

    let t = typeof last?.t === 'number' ? last.t : 0;
    if (last && !last.paused && typeof last.anchorServerMs === 'number') {
      t = Math.max(0, last.t + (now - last.anchorServerMs) / 1000);
    }

    if (action === 'pause') {
      const payload: StoredAnchor = {
        entryId,
        t,
        paused: true,
        anchorServerMs: now,
        hostControl: true,
      };
      publishPlayhead(roomId, payload as unknown as Record<string, unknown>);
      void persistPlayhead(roomId, payload);
      return NextResponse.json({ success: true, action: 'pause', playhead: payload });
    }

    // resume
    const resumeAtServerMs = Math.min(Math.max(now + RESUME_DELAY_MS, now - 1000), now + 5000);
    const payload: StoredAnchor = {
      entryId,
      t,
      paused: false,
      anchorServerMs: resumeAtServerMs,
      hostControl: true,
    };
    publishPlayhead(roomId, payload as unknown as Record<string, unknown>);
    void persistPlayhead(roomId, payload);
    return NextResponse.json({ success: true, action: 'resume', playhead: payload });
  } catch (err: any) {
    console.error('[playback]', err);
    return NextResponse.json({ error: err.message || 'Internal error' }, { status: 500 });
  }
}
