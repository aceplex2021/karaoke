/**
 * API: Register TV for Primary/Secondary Mode
 * POST /api/rooms/[roomId]/register-tv
 *
 * Atomic primary claim: UPDATE ... WHERE primary_tv_id IS NULL
 */

import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/server/lib/supabase';
import { notifyRoom } from '@/server/lib/db';
import { ensureKaraTvsTable } from '@/server/lib/kara-tvs';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: { roomId: string } }
) {
  try {
    const roomId = params.roomId;
    const body = await request.json();
    const { tv_id, profile, platform, engine_major, override } = body;

    if (!tv_id) {
      return NextResponse.json({ error: 'Missing tv_id' }, { status: 400 });
    }

    console.log('[API] Registering TV:', tv_id, 'for room:', roomId);

    const { data: room, error: roomError } = await supabaseAdmin
      .from('kara_rooms')
      .select('id, primary_tv_id, connected_tv_ids')
      .eq('id', roomId)
      .single();

    if (roomError || !room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const connectedBefore = Array.isArray(room.connected_tv_ids)
      ? room.connected_tv_ids
      : [];
    const alreadyConnected = connectedBefore.includes(tv_id);
    const primaryBefore = room.primary_tv_id;

    const { error: addTvError } = await supabaseAdmin.rpc('add_connected_tv', {
      p_room_id: roomId,
      p_tv_id: tv_id,
    });
    if (addTvError) {
      // Fallback without RPC: append in app
      console.warn('[API] add_connected_tv RPC failed, using fallback:', addTvError.message);
      if (!alreadyConnected) {
        const list = [...connectedBefore, tv_id];
        await supabaseAdmin
          .from('kara_rooms')
          .update({ connected_tv_ids: list })
          .eq('id', roomId);
      }
    }

    let isPrimary = false;
    let primaryChanged = false;

    if (room.primary_tv_id === tv_id) {
      isPrimary = true;
      console.log('[API] TV', tv_id, 'is already PRIMARY');
    } else if (!room.primary_tv_id) {
      const { data: claimed, error: claimError } = await supabaseAdmin
        .from('kara_rooms')
        .update({ primary_tv_id: tv_id })
        .eq('id', roomId)
        .is('primary_tv_id', null)
        .select('primary_tv_id')
        .maybeSingle();

      if (claimError) {
        console.error('[API] Failed to claim primary TV:', claimError);
        return NextResponse.json(
          { error: 'Failed to register as primary TV' },
          { status: 500 }
        );
      }

      if (claimed?.primary_tv_id === tv_id) {
        isPrimary = true;
        primaryChanged = true;
        console.log('[API] TV', tv_id, 'registered as PRIMARY (atomic)');
      } else {
        const { data: refreshed } = await supabaseAdmin
          .from('kara_rooms')
          .select('primary_tv_id')
          .eq('id', roomId)
          .single();
        isPrimary = refreshed?.primary_tv_id === tv_id;
        primaryChanged = refreshed?.primary_tv_id !== primaryBefore;
        console.log(
          '[API] TV',
          tv_id,
          isPrimary ? 'is PRIMARY after race' : 'registered as SECONDARY (lost primary race)'
        );
      }
    } else {
      isPrimary = false;
      console.log('[API] TV', tv_id, 'registered as SECONDARY');
    }

    // Quiet reconnect: already-listed secondary refresh must not wake primary refreshState
    const shouldNotify = !alreadyConnected || primaryChanged;
    if (shouldNotify) {
      await notifyRoom(roomId, 'tv_register');
    } else {
      console.log('[API] Quiet TV re-register (no notify):', tv_id);
    }

    // Optional profile bookkeeping — older clients send only { tv_id }
    let storedProfile: string | null = null;
    const validProfile = profile === 'full' || profile === 'stable' ? profile : null;
    if (validProfile) {
      try {
        await ensureKaraTvsTable();
        const incomingOverride = Boolean(override);
        const engineMajor =
          typeof engine_major === 'number' && Number.isFinite(engine_major)
            ? Math.trunc(engine_major)
            : engine_major == null || engine_major === ''
              ? null
              : Number.isFinite(Number(engine_major))
                ? Math.trunc(Number(engine_major))
                : null;
        const platformVal = typeof platform === 'string' && platform ? platform : null;

        const { data: existing } = await supabaseAdmin
          .from('kara_tvs')
          .select('tv_id, profile, override')
          .eq('tv_id', tv_id)
          .maybeSingle();

        const keepExistingProfile = Boolean(existing?.override) && !incomingOverride;
        storedProfile = keepExistingProfile && existing ? existing.profile : validProfile;

        const { error: upsertError } = await supabaseAdmin.from('kara_tvs').upsert(
          {
            tv_id,
            profile: storedProfile,
            platform: platformVal,
            engine_major: engineMajor,
            override: keepExistingProfile ? true : incomingOverride,
            last_seen: new Date().toISOString(),
          },
          { onConflict: 'tv_id' }
        );
        if (upsertError) {
          console.warn('[API] kara_tvs upsert failed:', upsertError.message);
          storedProfile = null;
        }
      } catch (err: any) {
        console.warn('[API] kara_tvs bookkeeping skipped:', err?.message || err);
        storedProfile = null;
      }
    }

    return NextResponse.json({
      success: true,
      is_primary: isPrimary,
      tv_id,
      notified: shouldNotify,
      profile: storedProfile,
    });
  } catch (error: any) {
    console.error('[API] Error in register-tv:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
