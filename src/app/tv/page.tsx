'use client';

import { useEffect, useState, useRef, useCallback, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { v4 as uuidv4 } from 'uuid';
import { api } from '@/lib/api';
import type { ReorderQueueRequest } from '@/shared/types';
import { getQRCodeUrl, getTvProfile, isStableTvProfile } from '@/lib/utils';
import QRCode from '@/components/QRCode';
import type { Room, QueueItem } from '@/shared/types';
import { YouTubePlayer, type YouTubePlayerHandle } from '@/components/YouTubePlayer';
import { appConfig } from '@/lib/config';
import { extractYouTubeId } from '@/lib/youtube';
import {
  connectRoomRealtime,
  fetchLastPlayhead,
  postPlayhead,
  syncServerClock,
  serverNow,
  type AnchorPayload,
} from '@/lib/realtime-client';

// Verbose logging is a real cost on old Smart TV browsers — no-op there, keep warn/error.
const tvLog: typeof console.log = (...args) => {
  if (typeof window !== 'undefined' && isStableTvProfile()) return;
  console.log(...args);
};

/**
 * Format seconds to MM:SS or HH:MM:SS
 */
function formatTime(seconds: number): string {
  if (!isFinite(seconds) || isNaN(seconds)) return '0:00';
  
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

/**
 * TV Mode - Passive playback client (Checkpoint B)
 * Backend is the only playback authority.
 * TV only:
 * 1. Polls room state every 2.5 seconds
 * 2. Fetches canonical state via getRoomState()
 * 3. Plays the URL from currentSong
 * 4. Reports ended/error to backend
 */
function TVModePageContent() {
  const searchParams = useSearchParams();
  const roomIdParam = searchParams.get('roomId');
  const codeParam = searchParams.get('code');
  
  const [room, setRoom] = useState<Room | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [currentSong, setCurrentSong] = useState<QueueItem | null>(null);
  const [upNext, setUpNext] = useState<QueueItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tvUserId, setTvUserId] = useState<string | null>(null); // Host user ID from localStorage
  const [tvId, setTvId] = useState<string | null>(null); // Unique ID for this TV instance
  const [isPrimaryTV, setIsPrimaryTV] = useState(false); // Is this the primary TV (with audio)?
  const [joinedMidSong, setJoinedMidSong] = useState(false); // legacy flag (no longer freezes playback)
  const [seekOffsetSeconds, setSeekOffsetSeconds] = useState(0); // primary mid-song resume only
  const [useRealtime, setUseRealtime] = useState(true); // v4.4: Use Realtime (fallback to polling if false)
  /** Secondary: false until first fresh playhead applied — prefer black over mismatch */
  const [followerSynced, setFollowerSynced] = useState(false);
  /** full = modern experience; stable = old Smart TV. 'full' on server + first paint to avoid hydration mismatch. */
  const [tvProfile, setTvProfile] = useState<'full' | 'stable'>('full');
  const tvProfileRef = useRef<'full' | 'stable'>('full');

  useEffect(() => {
    const info = getTvProfile();
    tvProfileRef.current = info.profile;
    setTvProfile(info.profile);
  }, []);

  useEffect(() => {
    tvProfileRef.current = tvProfile;
  }, [tvProfile]);
  
  const videoRef = useRef<HTMLVideoElement>(null);
  const youtubePlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const lastFollowerSeekAtRef = useRef(0);
  const followerSyncedRef = useRef(false);
  const sseUnsubRef = useRef<(() => void) | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [needsUserInteraction, setNeedsUserInteraction] = useState(false);
  const [hasUserInteracted, setHasUserInteracted] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [volume, setVolume] = useState(1);
  const [showVolumeSlider, setShowVolumeSlider] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showUpNextBanner, setShowUpNextBanner] = useState(false); // v4.5.1: Stable banner visibility
  const [showIntroBanner, setShowIntroBanner] = useState(false); // Singer intro flying banner (3 passes at song start)
  const [showGoHomeButton, setShowGoHomeButton] = useState(false); // Phase 1: Show "Go Home" button for expired rooms
  
  // Prevent stale refresh overwrites
  const requestIdRef = useRef<number>(0);
  const roomIdRef = useRef<string | null>(null);
  const pollingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const currentVideoSrcRef = useRef<string | null>(null);
  const currentSongRef = useRef<QueueItem | null>(null);
  const roomRef = useRef<Room | null>(null);
  const playingQueueItemIdRef = useRef<string | null>(null); // Track which queue item ID is actually playing
  const isAdvancingRef = useRef<boolean>(false); // Prevent double-firing of handleEnded
  const isPrimaryTVRef = useRef(false);
  const seekOffsetRef = useRef(0);
  const initialEntryIdRef = useRef<string | null>(null); // v4.4: Track entry ID when TV first connected
  const playbackLockRef = useRef<boolean>(false); // v4.7.1: Prevent concurrent play/pause operations
  const reconnectAttemptsRef = useRef(0); // v4.8.0: Real-time reconnection attempts counter
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshInFlightRef = useRef(false);
  const refreshPendingRef = useRef(false);
  const lastUiTimeUpdateRef = useRef(0);

  useEffect(() => {
    isPrimaryTVRef.current = isPrimaryTV;
  }, [isPrimaryTV]);

  useEffect(() => {
    seekOffsetRef.current = seekOffsetSeconds;
  }, [seekOffsetSeconds]);

  // Keep ended-handler ID in sync when reusing YouTube iframe across songs
  useEffect(() => {
    if (currentSong?.id) {
      playingQueueItemIdRef.current = currentSong.id;
    }
  }, [currentSong?.id]);

  // Singer intro banner: remount/restart 3 passes when a new song starts.
  // Stable TVs render a static pill (no animation → no onAnimationEnd) — hide via timer.
  useEffect(() => {
    if (currentSong?.id) {
      setShowIntroBanner(true);
      if (tvProfile === 'stable') {
        const timer = setTimeout(() => setShowIntroBanner(false), 8000);
        return () => clearTimeout(timer);
      }
    } else {
      setShowIntroBanner(false);
    }
  }, [currentSong?.id, tvProfile]);

  // Keep HTML5 mute in sync when primary/secondary flips mid-song
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = !isPrimaryTV;
    }
  }, [isPrimaryTV]);

  useEffect(() => {
    followerSyncedRef.current = followerSynced;
  }, [followerSynced]);

  // Anchor sync (Model 2): shared server clock.
  // position = anchor.t + (serverNow − anchor.anchorServerMs)/1000 when playing;
  // frozen at anchor.t when paused. Secondaries conform locally — no chase.

  // Primary
  const ANCHOR_HEARTBEAT_MS = 30000; // re-post anchor even when on-schedule (late joiners / server restart)
  const PRIMARY_SELF_CHECK_MS = 2000; // compare own player vs schedule
  const REANCHOR_DRIFT_SEC = 0.25; // own drift beyond this → re-anchor
  const RESUME_DELAY_MS = 400; // scheduled-resume lead time

  // Secondary
  const CONFORM_TICK_MS = 1000; // local-only check; no network
  const TRAIL_TARGET_SEC = 0.07; // aim: 70ms behind main
  const NEVER_AHEAD_EPS_SEC = 0.02; // local.t − expected > −0.02 counts as "ahead" → correct
  const LAG_LIMIT_SEC = 0.40; // behind more than this → correct
  const LOCK_OK_MIN_SEC = 0.02; // lock success: behind by 20…100ms
  const LOCK_OK_MAX_SEC = 0.10;
  const MAX_LOCK_SEEKS = 3;
  const LOCK_SEEK_SPACING_MS = 1200;
  const FREERUN_SEEK_COOLDOWN_MS = 3500; // after free-run seek, let YT settle before another
  const SEEK_COMP_INIT_SEC = 0.35; // initial YouTube seek-latency estimate
  const SEEK_COMP_MIN_SEC = 0.0;
  const SEEK_COMP_MAX_SEC = 1.5;
  const SEEK_COMP_ALPHA = 0.5; // EMA weight for new measurement
  const ANCHOR_POLL_MS = 20000; // backup poll for missed SSE

  const CLOCK_SYNC_REFRESH_MS = 5 * 60 * 1000; // re-sync server clock every 5 min
  const VISIBILITY_UNSYNC_MS = 2000;
  const YANK_TO_ZERO_LOCAL_SEC = 2;

  const markFollowerUnsynced = useCallback((reason: string) => {
    followerSyncedRef.current = false;
    setFollowerSynced(false);
    lastFollowerSeekAtRef.current = 0;
    anchorRef.current = null;
    lockPhaseRef.current = true;
    lockSeekCountRef.current = 0;
    seekCompRef.current = SEEK_COMP_INIT_SEC;
    pendingSeekMeasureRef.current = false;
    if (resumeWakeTimerRef.current) {
      clearTimeout(resumeWakeTimerRef.current);
      resumeWakeTimerRef.current = null;
    }
    tvLog('[tv] Secondary unsynced:', reason);
    const yt = youtubePlayerRef.current;
    if (yt) yt.pause();
    const video = videoRef.current;
    if (video && !video.paused) video.pause();
  }, []);

  const hiddenAtRef = useRef<number | null>(null);
  const pollDiagAtRef = useRef(0);
  /** Secondary: newest accepted anchor — conform tick computes expected position from it */
  const anchorRef = useRef<AnchorPayload | null>(null);
  /** True until lock success band reached against a non-seed anchor */
  const lockPhaseRef = useRef(false);
  const lockSeekCountRef = useRef(0);
  /** Adaptive YouTube seek-latency estimate (per session) */
  const seekCompRef = useRef(SEEK_COMP_INIT_SEC);
  /** A playing seek was issued — measure ahead on first conform tick with state 1 */
  const pendingSeekMeasureRef = useRef(false);
  /** One-shot timer so scheduled resume starts on time (conform tick is 1s) */
  const resumeWakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Primary: local copy of last posted anchor (server stamp estimated at POST) */
  const lastPostedAnchorRef = useRef<AnchorPayload | null>(null);
  const lastAnchorPostAtRef = useRef(0);
  /** Primary: entry for which the song-start anchor has been posted */
  const primaryAnchorEntryRef = useRef<string | null>(null);
  /** Primary: previous tick — song start = first tick where t advances for a new entry */
  const primaryLastTickRef = useRef<{ entryId: string; t: number } | null>(null);
  /** Primary: pending scheduled resume (server ms); hold own player until then */
  const scheduledResumeAtRef = useRef<number | null>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const readLocalPlayhead = useCallback((): {
    t: number;
    paused: boolean;
    state: number | null;
  } | null => {
    const yt = youtubePlayerRef.current;
    if (yt) {
      const state = yt.getPlayerState();
      return {
        t: yt.getCurrentTime(),
        paused: state === 2 || state === -1,
        state,
      };
    }
    const video = videoRef.current;
    if (video && video.src) {
      return { t: video.currentTime || 0, paused: video.paused, state: null };
    }
    return null;
  }, []);

  /** PRIMARY: post a fresh anchor. Gated only by "player ready & entry set". */
  const publishAnchor = useCallback(
    (
      reason: string,
      opts?: { paused?: boolean; t?: number; resumeAtServerMs?: number }
    ) => {
      if (!isPrimaryTVRef.current) return;
      const roomId = roomIdRef.current || roomRef.current?.id;
      const entryId = currentSongRef.current?.id;
      if (!roomId || !entryId) return;
      const local = readLocalPlayhead();
      if (!local) return;
      const t = opts?.t ?? local.t;
      const paused = opts?.paused ?? local.paused;
      const resumeAtServerMs = opts?.resumeAtServerMs;
      // Server stamps the real anchorServerMs on POST; estimate locally for self-check
      lastPostedAnchorRef.current = {
        entryId,
        t,
        paused,
        anchorServerMs: resumeAtServerMs ?? serverNow(),
      };
      lastAnchorPostAtRef.current = Date.now();
      tvLog('[tv] Publish anchor', {
        reason,
        t: t.toFixed(2),
        paused,
        ...(resumeAtServerMs != null
          ? { resumeInMs: Math.round(resumeAtServerMs - serverNow()) }
          : {}),
      });
      postPlayhead({ roomId, entryId, t, paused, resumeAtServerMs });
    },
    [readLocalPlayhead]
  );

  /** PRIMARY: time tick — post the song-start anchor on the first tick where t advances for a new entry. */
  const handlePrimaryTick = useCallback(
    (t: number) => {
      if (!isPrimaryTVRef.current) return;
      const entryId = currentSongRef.current?.id;
      if (!entryId || !Number.isFinite(t)) return;
      const last = primaryLastTickRef.current;
      primaryLastTickRef.current = { entryId, t };
      if (primaryAnchorEntryRef.current === entryId) return;
      if (last && last.entryId === entryId && t > last.t) {
        primaryAnchorEntryRef.current = entryId;
        publishAnchor('song-start');
      }
    },
    [publishAnchor]
  );

  /** PRIMARY: real play/pause transitions → pause anchor / scheduled resume. */
  const handlePrimaryPlayStateChange = useCallback(
    (playing: boolean) => {
      if (!isPrimaryTVRef.current) return;
      const entryId = currentSongRef.current?.id;
      if (!entryId) return;
      const anchor = lastPostedAnchorRef.current;

      if (!playing) {
        // Ignore the pause we issue ourselves while holding for a scheduled resume
        if (scheduledResumeAtRef.current != null) return;
        // Song not started yet (cued/unstarted) — nothing to anchor
        if (primaryAnchorEntryRef.current !== entryId) return;
        if (anchor && anchor.entryId === entryId && anchor.paused) return;
        publishAnchor('pause', { paused: true });
        return;
      }

      // playing === true
      const resumeAt = scheduledResumeAtRef.current;
      if (resumeAt != null) {
        if (serverNow() >= resumeAt) {
          scheduledResumeAtRef.current = null;
          return;
        }
        // Player started before the scheduled time — hold it
        const yt = youtubePlayerRef.current;
        if (yt) yt.pause();
        else videoRef.current?.pause();
        return;
      }
      if (anchor && anchor.entryId === entryId && anchor.paused) {
        // Resume intent → scheduled resume so all displays start together
        const resumeAtServerMs = serverNow() + RESUME_DELAY_MS;
        scheduledResumeAtRef.current = resumeAtServerMs;
        const yt = youtubePlayerRef.current;
        if (yt) yt.pause();
        else videoRef.current?.pause();
        publishAnchor('resume', {
          paused: false,
          t: anchor.t,
          resumeAtServerMs,
        });
        if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = setTimeout(() => {
          resumeTimerRef.current = null;
          if (scheduledResumeAtRef.current !== resumeAtServerMs) return;
          scheduledResumeAtRef.current = null;
          const yt2 = youtubePlayerRef.current;
          if (yt2) yt2.play();
          else videoRef.current?.play().catch(() => {});
        }, Math.max(0, resumeAtServerMs - serverNow()));
      }
    },
    [publishAnchor]
  );

  /**
   * PRIMARY: apply host-phone remote pause/resume (hostControl playhead).
   * Secondaries get the same packet via normal applyAnchor; primary normally ignores playhead.
   */
  const applyHostRemoteControl = useCallback(
    (payload: AnchorPayload) => {
      if (!isPrimaryTVRef.current) return;
      if (!payload.entryId || !Number.isFinite(payload.t) || payload.t < 0) return;
      const entryId = currentSongRef.current?.id;
      if (!entryId || payload.entryId !== entryId) return;

      const yt = youtubePlayerRef.current;
      const video = videoRef.current;

      lastPostedAnchorRef.current = {
        entryId: payload.entryId,
        t: payload.t,
        paused: payload.paused,
        anchorServerMs: payload.anchorServerMs,
        hostControl: true,
      };

      if (payload.paused) {
        if (resumeTimerRef.current) {
          clearTimeout(resumeTimerRef.current);
          resumeTimerRef.current = null;
        }
        scheduledResumeAtRef.current = null;
        if (yt) yt.pause();
        else if (video && !video.paused) video.pause();
        setIsPlaying(false);
        setCurrentTime(payload.t);
        tvLog('[tv] Host remote pause at', payload.t.toFixed(2), 's');
        return;
      }

      // Resume: same scheduled-resume pattern as on-TV unpause
      const resumeAtServerMs = payload.anchorServerMs;
      scheduledResumeAtRef.current = resumeAtServerMs;
      if (yt) yt.pause();
      else if (video && !video.paused) video.pause();
      setIsPlaying(false);
      setCurrentTime(payload.t);
      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = setTimeout(() => {
        resumeTimerRef.current = null;
        if (scheduledResumeAtRef.current !== resumeAtServerMs) return;
        scheduledResumeAtRef.current = null;
        const yt2 = youtubePlayerRef.current;
        if (yt2) yt2.play();
        else videoRef.current?.play().catch(() => {});
        setIsPlaying(true);
        tvLog('[tv] Host remote resume fired');
      }, Math.max(0, resumeAtServerMs - serverNow()));
      tvLog('[tv] Host remote resume scheduled in', Math.max(0, resumeAtServerMs - serverNow()), 'ms');
    },
    []
  );

  /** PRIMARY: seek (scrub / ±10s) then republish anchor so Model 2 secondaries re-lock. */
  const seekPrimary = useCallback(
    (rawTime: number) => {
      if (!isPrimaryTVRef.current) return;
      const yt = youtubePlayerRef.current;
      const video = videoRef.current;
      let dur = 0;
      if (yt) dur = yt.getDuration() || 0;
      else if (video && Number.isFinite(video.duration)) dur = video.duration;
      const clamped =
        dur > 0 ? Math.max(0, Math.min(rawTime, Math.max(0, dur - 0.25))) : Math.max(0, rawTime);
      if (yt) {
        yt.seekTo(clamped);
      } else if (video) {
        video.currentTime = clamped;
      } else {
        return;
      }
      setCurrentTime(clamped);
      // Pass t explicitly — YouTube getCurrentTime() can lag briefly after seekTo
      publishAnchor('manual-seek', { t: clamped });
    },
    [publishAnchor]
  );

  /**
   * SECONDARY: conform the local player to the anchor schedule — LOCAL ONLY, no network.
   * Runs every CONFORM_TICK_MS and after anchor intake / player ready.
   */
  const conformToAnchor = useCallback(() => {
    if (isPrimaryTVRef.current) return;
    const anchor = anchorRef.current;
    if (!anchor?.entryId) return;
    const currentId = currentSongRef.current?.id;
    if (anchor.entryId !== currentId) return;

    const yt = youtubePlayerRef.current;
    const video = videoRef.current;
    // Anchor stays pending until the player is ready
    if (!yt && !(video && video.src)) return;

    const local = readLocalPlayhead();
    if (!local) return;
    const localT = local.t;
    const now = serverNow();
    const nowMs = Date.now();

    const pauseLocal = () => {
      if (yt) {
        if (local.state === 1 || local.state === 3) yt.pause();
      } else if (video && !video.paused) video.pause();
    };
    const playLocal = () => {
      if (yt) {
        if (local.state === 2 || local.state === -1 || local.state === 5) yt.play();
      } else if (video && video.paused) video.play().catch(() => {});
    };
    const seekLocal = (target: number) => {
      const to = Math.max(0, target);
      if (yt) yt.seekTo(to);
      else if (video) {
        try {
          video.currentTime = to;
        } catch {
          /* ignore */
        }
      }
    };
    const markSynced = () => {
      if (!followerSyncedRef.current) {
        followerSyncedRef.current = true;
        setFollowerSynced(true);
        tvLog(
          '[tv] Secondary synced at',
          localT.toFixed(2),
          's',
          lockPhaseRef.current ? '(lock phase)' : ''
        );
      }
    };

    // Paused anchor: freeze on the exact frame (paused seek = frame-exact, free)
    if (anchor.paused) {
      pauseLocal();
      if (Math.abs(localT - anchor.t) > 0.05) seekLocal(anchor.t);
      markSynced();
      return;
    }

    // Scheduled resume pending: hold at anchor.t until the server time arrives
    if (now < anchor.anchorServerMs) {
      pauseLocal();
      if (Math.abs(localT - anchor.t) > 0.05) seekLocal(anchor.t);
      markSynced();
      if (!resumeWakeTimerRef.current) {
        resumeWakeTimerRef.current = setTimeout(() => {
          resumeWakeTimerRef.current = null;
          conformToAnchorRef.current();
        }, Math.max(0, anchor.anchorServerMs - now) + 10);
      }
      return;
    }

    const expected = anchor.t + (now - anchor.anchorServerMs) / 1000;

    // Only toggle play/pause when state differs — yt.play() every tick stresses Smart TVs
    playLocal();
    markSynced();

    // Skip measurement/corrections entirely while buffering — including lock phase
    if (local.state === 3) return;

    const ahead = localT - expected; // negative = behind main

    // Adaptive seek-latency compensation: measure on first playing tick after a seek
    if (pendingSeekMeasureRef.current && local.state === 1) {
      pendingSeekMeasureRef.current = false;
      const next =
        seekCompRef.current + SEEK_COMP_ALPHA * (-TRAIL_TARGET_SEC - ahead);
      seekCompRef.current = Math.min(
        SEEK_COMP_MAX_SEC,
        Math.max(SEEK_COMP_MIN_SEC, next)
      );
    }

    const correctiveSeek = (reason: string): boolean => {
      const target = Math.max(0, expected + seekCompRef.current - TRAIL_TARGET_SEC);
      // Yank-to-zero guard: a seed/t≈0 anchor never pulls a player >2s in back to the start
      if (
        localT > YANK_TO_ZERO_LOCAL_SEC &&
        target < 0.5 &&
        (anchor.seed === true || expected < 0.5)
      ) {
        if (nowMs - pollDiagAtRef.current > 5000) {
          pollDiagAtRef.current = nowMs;
          console.warn('[tv] Ignoring yank-to-zero anchor', {
            local: localT.toFixed(2),
            target: target.toFixed(2),
            seed: anchor.seed === true,
          });
        }
        return false;
      }
      lastFollowerSeekAtRef.current = nowMs;
      pendingSeekMeasureRef.current = true;
      tvLog('[tv] Conform seek', {
        reason,
        from: localT.toFixed(2),
        to: target.toFixed(2),
        expected: expected.toFixed(2),
        aheadMs: (ahead * 1000).toFixed(0),
        comp: seekCompRef.current.toFixed(2),
        lockN: lockSeekCountRef.current,
      });
      seekLocal(target);
      return true;
    };

    if (lockPhaseRef.current) {
      if (anchor.seed === true) {
        // Seed anchor: play from the computed position, but hold lock phase
        // until the primary's live (non-seed) anchor arrives
        if (
          (ahead > -NEVER_AHEAD_EPS_SEC || ahead < -LAG_LIMIT_SEC) &&
          nowMs - lastFollowerSeekAtRef.current >= LOCK_SEEK_SPACING_MS
        ) {
          correctiveSeek('seed');
        }
        return;
      }
      if (ahead >= -LOCK_OK_MAX_SEC && ahead <= -LOCK_OK_MIN_SEC) {
        lockPhaseRef.current = false;
        lockSeekCountRef.current = 0;
        tvLog('[tv] Anchor lock OK', {
          errMs: (ahead * 1000).toFixed(0),
        });
        return;
      }
      if (lockSeekCountRef.current >= MAX_LOCK_SEEKS) {
        lockPhaseRef.current = false;
        console.warn('[tv] Lock seek cap — free-run', {
          aheadMs: (ahead * 1000).toFixed(0),
        });
        return;
      }
      if (nowMs - lastFollowerSeekAtRef.current >= LOCK_SEEK_SPACING_MS) {
        if (correctiveSeek('lock')) lockSeekCountRef.current += 1;
      }
      return;
    }

    // Free-run: correct only when ahead (or too close) or lagging > LAG_LIMIT_SEC
    if (
      (ahead > -NEVER_AHEAD_EPS_SEC || ahead < -LAG_LIMIT_SEC) &&
      nowMs - lastFollowerSeekAtRef.current >= FREERUN_SEEK_COOLDOWN_MS
    ) {
      correctiveSeek('free-run');
    }
  }, [readLocalPlayhead]);

  const conformToAnchorRef = useRef<() => void>(() => {});
  conformToAnchorRef.current = conformToAnchor;

  /**
   * SECONDARY: anchor intake (SSE + backup poll + late-join fetch).
   * Validates entryId, keeps newest anchorServerMs, then conforms locally.
   */
  const applyAnchor = useCallback(
    (payload: AnchorPayload) => {
      if (isPrimaryTVRef.current) return;
      if (!payload.entryId || !Number.isFinite(payload.t) || payload.t < 0) return;
      const currentId = currentSongRef.current?.id;
      const roomEntryId = roomRef.current?.current_entry_id;
      // While unsynced, accept room current entry (song-change / refresh race before local song mounts)
      const entryOk =
        payload.entryId === currentId ||
        (!followerSyncedRef.current &&
          roomEntryId != null &&
          payload.entryId === roomEntryId);
      if (!entryOk) {
        const now = Date.now();
        if (now - pollDiagAtRef.current > 5000) {
          pollDiagAtRef.current = now;
          console.warn('[tv] Anchor entryId mismatch', {
            payload: payload.entryId,
            currentId,
            roomEntryId,
          });
        }
        return;
      }
      const prev = anchorRef.current;
      // Newest anchorServerMs wins; older anchors ignored unless entryId differs
      if (
        prev &&
        prev.entryId === payload.entryId &&
        payload.anchorServerMs <= prev.anchorServerMs
      ) {
        return;
      }
      if (!prev || prev.entryId !== payload.entryId) {
        lockPhaseRef.current = true;
        lockSeekCountRef.current = 0;
      }
      anchorRef.current = payload;
      conformToAnchor();
    },
    [conformToAnchor]
  );

  // §3.3 — sync server clock on mount; refresh every 5 min (do not block render)
  useEffect(() => {
    void syncServerClock();
    const id = window.setInterval(() => {
      void syncServerClock();
    }, CLOCK_SYNC_REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  // §3.4 — primary self-check + heartbeat
  useEffect(() => {
    if (!room?.id || !isPrimaryTV) return;
    const id = window.setInterval(() => {
      if (!isPrimaryTVRef.current) return;
      const last = lastPostedAnchorRef.current;
      const local = readLocalPlayhead();
      if (last && local && !local.paused && !last.paused) {
        const expected =
          last.t + (serverNow() - last.anchorServerMs) / 1000;
        if (Math.abs(local.t - expected) > REANCHOR_DRIFT_SEC) {
          publishAnchor('self-check-drift');
        }
      }
      if (
        lastPostedAnchorRef.current &&
        Date.now() - lastAnchorPostAtRef.current > ANCHOR_HEARTBEAT_MS
      ) {
        publishAnchor('heartbeat');
      }
    }, PRIMARY_SELF_CHECK_MS);
    return () => window.clearInterval(id);
  }, [room?.id, isPrimaryTV, publishAnchor, readLocalPlayhead]);

  // §3.5 — secondary conform tick (local only)
  useEffect(() => {
    if (!room?.id || isPrimaryTV) return;
    const id = window.setInterval(() => {
      conformToAnchorRef.current();
    }, CONFORM_TICK_MS);
    return () => window.clearInterval(id);
  }, [room?.id, isPrimaryTV]);

  // §3.5 — secondary backup poll for missed SSE
  useEffect(() => {
    if (!room?.id || isPrimaryTV) return;
    const roomId = room.id;
    const pull = () => {
      if (isPrimaryTVRef.current) return;
      fetchLastPlayhead(roomId).then((p) => {
        if (isPrimaryTVRef.current || !p) return;
        applyAnchor(p);
      });
    };
    const id = window.setInterval(pull, ANCHOR_POLL_MS);
    return () => window.clearInterval(id);
  }, [room?.id, isPrimaryTV, applyAnchor]);

  // Only unsync after a real hide (≥2s), not every focus flicker
  useEffect(() => {
    const onVis = () => {
      if (isPrimaryTVRef.current) return;
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        return;
      }
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (hiddenAt == null) return;
      const hiddenFor = Date.now() - hiddenAt;
      if (hiddenFor < VISIBILITY_UNSYNC_MS) return;
      markFollowerUnsynced(`tab hidden ${Math.round(hiddenFor / 1000)}s`);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [markFollowerUnsynced]);

  const getTvAdvanceOpts = () => {
    const id = tvId || (typeof window !== 'undefined' ? localStorage.getItem('tv_id') : null);
    return id ? { tvId: id } : {};
  };
  
  // v4.8.0: Real-time constants
  const MAX_RECONNECT_ATTEMPTS = 5;
  const RECONNECT_DELAY_MS = 5000; // 5 seconds between reconnection attempts
  const FALLBACK_POLLING_INTERVAL = 7500; // 7.5 seconds (slower polling for fallback)

  // Load room from localStorage or URL - setup polling
  useEffect(() => {
    const storedRoomId = localStorage.getItem('tv_room_id');
    const storedUserId = localStorage.getItem('tv_user_id'); // Host user ID

    // Load host user ID
    if (storedUserId) {
      setTvUserId(storedUserId);
      tvLog('[tv] Loaded host user ID from localStorage:', storedUserId);
    }

    // Generate or load unique TV ID
    let currentTvId = localStorage.getItem('tv_id');
    if (!currentTvId) {
      // Generate new UUID for this TV
      currentTvId = uuidv4();
      localStorage.setItem('tv_id', currentTvId);
      tvLog('[tv] Generated new TV ID:', currentTvId);
    } else {
      tvLog('[tv] Loaded TV ID from localStorage:', currentTvId);
    }
    setTvId(currentTvId);

    // Resolve room: code > roomId param > localStorage
    const resolveAndLoadRoom = async () => {
      let roomId: string | null = null;

      // Priority 1: Resolve code to roomId
      if (codeParam) {
        const code = codeParam.toUpperCase();
        tvLog('[tv] Resolving code:', code);
        try {
          const response = await fetch(`/api/rooms/code/${code}`);
          if (response.ok) {
            const data = await response.json();
            roomId = data.room.id as string;
            tvLog('[tv] Resolved code to roomId:', roomId);
            // Save to localStorage for future loads
            localStorage.setItem('tv_room_id', roomId);
          } else {
            // Phase 1: Check if room expired or not found (410/404)
            const isRoomExpired = response.status === 410 || response.status === 404;
            if (isRoomExpired) {
              setError('Room expired or doesn\'t exist. Host needs to create a new room.');
              setShowGoHomeButton(true);
            } else {
              // Real app error - preserve original message
              const errorData = await response.json().catch(() => ({ error: 'Room not found' }));
              setError(errorData.error || `Room code "${code}" not found`);
            }
            setLoading(false);
            return;
          }
        } catch (err: any) {
          console.error('[tv] Error resolving code:', err);
          // Phase 1: Check if it's a room expiry error
          const isRoomExpired = err.status === 410 || err.status === 404;
          if (isRoomExpired) {
            setError('Room expired or doesn\'t exist. Host needs to create a new room.');
            setShowGoHomeButton(true);
          } else {
            // Real app error - preserve original message
            setError(err.message || 'Failed to resolve room code');
          }
          setLoading(false);
          return;
        }
      }
      // Priority 2: Direct roomId param
      else if (roomIdParam) {
        roomId = roomIdParam;
        localStorage.setItem('tv_room_id', roomId);
      }
      // Priority 3: localStorage
      else if (storedRoomId) {
        roomId = storedRoomId;
      }

      if (!roomId) {
        setError('No room ID or code found. Please scan QR code or create a room first.');
        setLoading(false);
        return;
      }

      // Cleanup previous polling if roomId changed
      if (pollingIntervalRef.current && roomIdRef.current !== roomId) {
        tvLog('[tv] Room ID changed, cleaning up previous polling');
        clearInterval(pollingIntervalRef.current);
        pollingIntervalRef.current = null;
      }

      loadRoom(roomId);
    };

    resolveAndLoadRoom();
    
    // Cleanup on unmount or roomId change
    return () => {
      if (pollingIntervalRef.current) {
        clearInterval(pollingIntervalRef.current);
        pollingIntervalRef.current = null;
      }
      if (sseUnsubRef.current) {
        sseUnsubRef.current();
        sseUnsubRef.current = null;
      }
      reconnectAttemptsRef.current = 0;
    };
  }, [codeParam, roomIdParam]);

  // Leave page warning (v4.3)
  const allowUnloadRef = useRef(false);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (allowUnloadRef.current) return;
      e.preventDefault();
      e.returnValue = ''; // Required for Chrome
      return 'Are you sure you want to leave? This will close the TV display.';
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  const playerTimeRef = useRef(0);
  const playerDurationRef = useRef(0);
  const ytPlayerStateRef = useRef<number | null>(null);
  const bannerLoggedSongRef = useRef<string | null>(null);
  const watchdogLastTimeRef = useRef(0);
  const watchdogLastAdvanceAtRef = useRef(Date.now());

  // Reset progress when the playing queue item changes (YouTube remounts don't clear parent state)
  useEffect(() => {
    setCurrentTime(0);
    setDuration(0);
    setShowUpNextBanner(false);
    playerTimeRef.current = 0;
    playerDurationRef.current = 0;
    ytPlayerStateRef.current = null;
    bannerLoggedSongRef.current = null;
  }, [currentSong?.id]);

  useEffect(() => {
    playerTimeRef.current = currentTime;
  }, [currentTime]);

  useEffect(() => {
    if (duration > 0) playerDurationRef.current = duration;
  }, [duration]);

  // Stall watchdog (stable TV profile only): if playhead stops advancing while
  // a song should be playing, reload once (max every 2 min). Late-join sync recovers.
  useEffect(() => {
    if (tvProfile !== 'stable') return;

    const STALL_MS = 20_000;
    const CHECK_MS = 5_000;
    const RELOAD_COOLDOWN_MS = 120_000;
    const STORAGE_KEY = 'kara_tv_watchdog_reload_at';

    watchdogLastTimeRef.current = playerTimeRef.current;
    watchdogLastAdvanceAtRef.current = Date.now();

    const timer = setInterval(() => {
      const t = playerTimeRef.current;
      if (t > watchdogLastTimeRef.current + 0.25) {
        watchdogLastTimeRef.current = t;
        watchdogLastAdvanceAtRef.current = Date.now();
        return;
      }

      const shouldBePlaying =
        !!currentSongRef.current &&
        isPlaying &&
        !needsUserInteraction &&
        (!isPrimaryTVRef.current ? followerSyncedRef.current : true);

      if (!shouldBePlaying) {
        watchdogLastAdvanceAtRef.current = Date.now();
        return;
      }

      if (Date.now() - watchdogLastAdvanceAtRef.current < STALL_MS) return;

      try {
        const last = Number(sessionStorage.getItem(STORAGE_KEY) || '0');
        if (Date.now() - last < RELOAD_COOLDOWN_MS) return;
        sessionStorage.setItem(STORAGE_KEY, String(Date.now()));
      } catch {
        // sessionStorage may be unavailable — still attempt one reload
      }

      console.warn('[tv] Stall watchdog: playhead frozen >20s — reloading');
      allowUnloadRef.current = true;
      window.location.reload();
    }, CHECK_MS);

    return () => clearInterval(timer);
  }, [tvProfile, isPlaying, needsUserInteraction, currentSong?.id]);

  // Up Next banner: last 90s. Wall-clock blended with player time so YT pause/buffer
  // cannot freeze remaining (prod logs: timeRemaining stuck at ~34s while state=PAUSED).
  useEffect(() => {
    if (!upNext || !currentSong) {
      setShowUpNextBanner(false);
      return;
    }

    const evaluate = () => {
      const metaDuration =
        (typeof currentSong.duration === 'number' && currentSong.duration > 0
          ? currentSong.duration
          : null) ||
        (typeof currentSong.song?.duration === 'number' && currentSong.song.duration > 0
          ? currentSong.song.duration
          : null) ||
        0;
      const effectiveDuration =
        playerDurationRef.current > 0 ? playerDurationRef.current : metaDuration;

      if (!Number.isFinite(effectiveDuration) || effectiveDuration <= 0) {
        setShowUpNextBanner(false);
        return;
      }

      const startedAt =
        roomRef.current?.current_song_started_at || currentSong.started_at || null;
      let wallElapsed = 0;
      if (startedAt) {
        wallElapsed = (Date.now() - new Date(startedAt).getTime()) / 1000;
        if (!Number.isFinite(wallElapsed) || wallElapsed < 0) wallElapsed = 0;
      }

      const playerTime = playerTimeRef.current;
      const ytState = ytPlayerStateRef.current;
      // -1 unstarted, 2 paused, 3 buffering — player clock often stalls
      const playerStalled = ytState === -1 || ytState === 2 || ytState === 3;

      let effectiveTime = playerTime;
      if (wallElapsed > 0 && (playerStalled || wallElapsed > playerTime + 1.5)) {
        effectiveTime = Math.max(playerTime, wallElapsed);
      }
      effectiveTime = Math.min(Math.max(0, effectiveTime), effectiveDuration);

      const timeRemaining = effectiveDuration - effectiveTime;
      setShowUpNextBanner((visible) => {
        if (timeRemaining <= 0.5) return false;
        if (!visible && timeRemaining <= 90) {
          if (bannerLoggedSongRef.current !== currentSong.id) {
            bannerLoggedSongRef.current = currentSong.id;
            tvLog('[tv] Up Next banner on', {
              title: upNext.title,
              singer: upNext.user_name,
              timeRemaining,
              effectiveDuration,
              playerTime,
              wallElapsed,
              ytState,
            });
          }
          return true;
        }
        if (visible && timeRemaining <= 95) return true;
        return false;
      });
    };

    evaluate();
    const id = setInterval(evaluate, 1000);
    return () => clearInterval(id);
  }, [upNext, currentSong]);

  // v4.6.0: Sidebar removed - QR code now always visible

  /**
   * Deterministic refresh function (canonical HTTP fetch)
   * Fetches complete room state from backend (single source of truth)
   * Always renders the song referenced by room.current_entry_id (single source of truth)
   * Uses requestIdRef to prevent stale overwrites
   * Memoized with useCallback to ensure stable reference for debounced function
   */
  const refreshState = useCallback(async (roomId: string) => {
    // Coalesce: Smart TVs die when NOTIFY storms stack concurrent getRoomState calls
    if (refreshInFlightRef.current) {
      refreshPendingRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    try {
      do {
        refreshPendingRef.current = false;
        const requestId = ++requestIdRef.current;
        try {
          const state = await api.getRoomState(roomId, tvUserId || undefined);

          if (initialEntryIdRef.current && state.room.current_entry_id !== initialEntryIdRef.current) {
            setJoinedMidSong(false);
            initialEntryIdRef.current = null;
          }

          if (requestId === requestIdRef.current) {
            const prevEntryId = roomRef.current?.current_entry_id;
            const nextEntryId = state.room.current_entry_id;
            const sameSong =
              prevEntryId != null &&
              nextEntryId != null &&
              prevEntryId === nextEntryId &&
              currentSongRef.current?.id === state.currentSong?.id;

            setRoom(state.room);
            roomRef.current = state.room;
            // Keep player object stable when same entry — avoids hitch/restart on soft refreshes
            if (!sameSong) {
              setCurrentSong(state.currentSong);
              currentSongRef.current = state.currentSong;
            } else if (state.currentSong) {
              currentSongRef.current = state.currentSong;
            }
            setQueue(state.queue);
            setUpNext(state.upNext);
            // New song: reset anchor/lock; secondary unsyncs until new anchor locks
            if (nextEntryId !== prevEntryId) {
              setSeekOffsetSeconds(0);
              seekOffsetRef.current = 0;
              anchorRef.current = null;
              lockPhaseRef.current = true;
              lockSeekCountRef.current = 0;
              primaryAnchorEntryRef.current = null;
              primaryLastTickRef.current = null;
              lastPostedAnchorRef.current = null;
              lastAnchorPostAtRef.current = 0;
              scheduledResumeAtRef.current = null;
              if (resumeTimerRef.current) {
                clearTimeout(resumeTimerRef.current);
                resumeTimerRef.current = null;
              }
              if (!isPrimaryTVRef.current) {
                markFollowerUnsynced('song change');
              }
            }
          }
        } catch (err: any) {
          if (requestId === requestIdRef.current) {
            console.error('Failed to refresh room state:', err);
            const isRoomExpired = err.status === 410 || err.status === 404;
            if (isRoomExpired) {
              setError('Room expired or doesn\'t exist. Host needs to create a new room.');
              setShowGoHomeButton(true);
              setRoom(null);
              setCurrentSong(null);
            } else {
              setError(err.message || 'Failed to refresh room state');
              setShowGoHomeButton(false);
            }
          }
        }
      } while (refreshPendingRef.current);
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [markFollowerUnsynced]);

  /**
   * Start polling room state (fallback mode)
   */
  const startPolling = useCallback((roomId: string, interval: number = FALLBACK_POLLING_INTERVAL) => {
    if (pollingIntervalRef.current) {
      clearInterval(pollingIntervalRef.current);
      pollingIntervalRef.current = null;
    }

    tvLog(`[tv] Starting polling fallback (${interval}ms interval)`);
    refreshState(roomId);
    pollingIntervalRef.current = setInterval(() => {
      const currentRoomId = roomIdRef.current;
      if (currentRoomId) {
        tvLog('[tv] Polling refreshState');
        refreshState(currentRoomId);
      }
    }, interval);
  }, [refreshState]);

  /**
   * SSE realtime: room/queue NOTIFY fanout + playhead packets
   */
  const subscribeToRoom = useCallback((roomId: string) => {
    if (sseUnsubRef.current) {
      sseUnsubRef.current();
      sseUnsubRef.current = null;
    }

    tvLog('[tv] Setting up SSE realtime for room:', roomId);
    let errorCount = 0;

    const unsub = connectRoomRealtime(roomId, {
      onReady: () => {
        tvLog('[tv] ✅ SSE realtime connected');
        errorCount = 0;
        reconnectAttemptsRef.current = 0;
        if (pollingIntervalRef.current) {
          clearInterval(pollingIntervalRef.current);
          pollingIntervalRef.current = null;
        }
      },
      onRoom: (payload) => {
        // Soft presence: never let another TV's register hitch primary playback
        const soft =
          payload?.event === 'tv_register' || payload?.event === 'tv_presence';
        if (soft && isPrimaryTVRef.current) {
          return;
        }
        // Debounce NOTIFY storms — longer on stable TVs to avoid main-thread jank
        const debounceMs = isStableTvProfile() ? 900 : 500;
        if (sseRefreshTimerRef.current) clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = setTimeout(() => {
          refreshState(roomId).then(() => {
            const currentTvId = localStorage.getItem('tv_id');
            const primaryId = roomRef.current?.primary_tv_id;
            if (currentTvId && primaryId) {
              const isNowPrimary = primaryId === currentTvId;
              if (isNowPrimary !== isPrimaryTVRef.current) {
                setIsPrimaryTV(isNowPrimary);
              }
            }
          });
        }, debounceMs);
      },
      onPlayhead: (payload) => {
        if (!payload.entryId) return;
        // Primary normally ignores playhead; host-phone remote is the exception
        if (isPrimaryTVRef.current) {
          if (payload.hostControl) applyHostRemoteControl(payload);
          return;
        }
        applyAnchor(payload);
      },
      onError: () => {
        errorCount += 1;
        console.error('[tv] ❌ SSE realtime error', errorCount);
        if (errorCount >= MAX_RECONNECT_ATTEMPTS) {
          console.error('[tv] Max SSE errors — falling back to polling');
          setUseRealtime(false);
          unsub();
          sseUnsubRef.current = null;
          startPolling(roomId, FALLBACK_POLLING_INTERVAL);
        }
      },
    });

    sseUnsubRef.current = () => {
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
      unsub();
    };
  }, [refreshState, applyAnchor, applyHostRemoteControl, startPolling]);

  const loadRoom = async (roomId: string) => {
    try {
      // Initial load
      await refreshState(roomId);
      localStorage.setItem('tv_room_id', roomId);
      roomIdRef.current = roomId;
      
      // Ensure host user ID is stored (if room was just created)
      const storedUserId = localStorage.getItem('tv_user_id');
      if (storedUserId) {
        setTvUserId(storedUserId);
      }
      
      // Register as primary TV if no primary exists (v4.3)
      const currentTvId = localStorage.getItem('tv_id');
      let isPrimary = false;
      if (currentTvId) {
        try {
          const tvInfo = getTvProfile();
          const response = await fetch(`/api/rooms/${roomId}/register-tv`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tv_id: currentTvId,
              profile: tvInfo.profile,
              platform: tvInfo.platform,
              engine_major: tvInfo.engineMajor,
              override: tvInfo.override,
            }),
          });
          
          if (response.ok) {
            const data = await response.json();
            isPrimary = data.is_primary;
            setIsPrimaryTV(isPrimary);
            tvLog('[tv] Registered as', isPrimary ? 'PRIMARY' : 'SECONDARY', 'TV');
          }
        } catch (err) {
          console.error('[tv] Failed to register TV:', err);
          // Default to secondary if registration fails
          setIsPrimaryTV(false);
        }
      }
      
      // Secondary: paused/black until first anchor. Primary starts normally.
      setSeekOffsetSeconds(0);
      seekOffsetRef.current = 0;
      followerSyncedRef.current = isPrimary;
      setFollowerSynced(isPrimary);
      lastFollowerSeekAtRef.current = 0;
      anchorRef.current = null;
      lockPhaseRef.current = !isPrimary;
      lockSeekCountRef.current = 0;
      seekCompRef.current = SEEK_COMP_INIT_SEC;
      primaryAnchorEntryRef.current = null;
      primaryLastTickRef.current = null;
      lastPostedAnchorRef.current = null;
      lastAnchorPostAtRef.current = 0;
      if (isPrimary) {
        tvLog('[tv] ✅ Primary — clock source for room');
      } else {
        tvLog('[tv] Secondary — paused until primary anchor');
      }
      setJoinedMidSong(false);
      initialEntryIdRef.current = null;
      
      // v4.4: Use Realtime subscription with polling fallback
      // v4.8.0: Reset reconnect attempts on room load
      reconnectAttemptsRef.current = 0;
      
      if (useRealtime) {
        subscribeToRoom(roomId);
      } else {
        startPolling(roomId, FALLBACK_POLLING_INTERVAL);
      }
      
      setLoading(false);
    } catch (err: any) {
      // Phase 1: Check if it's a room expiry error (410 or 404)
      const isRoomExpired = err.status === 410 || err.status === 404;
      if (isRoomExpired) {
        setError('Room expired or doesn\'t exist. Host needs to create a new room.');
        setShowGoHomeButton(true);
        setRoom(null); // Clear room so error display shows
      } else {
        // Real app error - preserve original message for troubleshooting
        setError(err.message || 'Failed to load room');
        setShowGoHomeButton(false);
      }
      setLoading(false);
    }
  };

  // Calculate if current TV session is the host
  const isHost = room && tvUserId && room.host_id === tvUserId;

  /**
   * Manual advance handler for "Play Next" button
   */
  const handleManualAdvance = async () => {
    if (!room) return;
    if (!isPrimaryTVRef.current) {
      setError('Only primary TV can skip');
      return;
    }
    
    tvLog('[tv] Manual advance triggered');
    try {
      await api.advancePlayback(room.id, getTvAdvanceOpts());
      tvLog('[tv] /advance succeeded (manual)');
    } catch (err: any) {
      console.error('[tv] Failed to advance manually:', err);
      setError('Failed to skip to next song');
    }
  };

  /**
   * Handle video timeupdate event - stable callback for both addEventListener and onTimeUpdate prop
   * This ensures progress bar updates continuously (like fullscreen)
   */
  const handleTimeUpdate = useCallback(() => {
    const currentVideo = videoRef.current;
    if (currentVideo && isFinite(currentVideo.currentTime) && currentVideo.currentTime >= 0) {
      // Keep banner/watchdog timing ref live even when state updates are skipped below
      playerTimeRef.current = currentVideo.currentTime;
      if (isPrimaryTVRef.current) {
        handlePrimaryTick(currentVideo.currentTime);
      }
      // Stable (either role): no per-tick UI state. Full secondaries: no transport bar.
      if (tvProfileRef.current === 'stable') return;
      if (!isPrimaryTVRef.current) return;
      // Always update - this is what fullscreen uses
      setCurrentTime(currentVideo.currentTime);
    }
  }, [handlePrimaryTick]);

  /**
   * Handle playback error - advance to next song
   */
  const handlePlaybackError = useCallback(async () => {
    console.error('[tv] Playback error - advancing to next song');
    setError('Playback error - skipping to next song');

    if (!isPrimaryTVRef.current) {
      tvLog('[tv] Secondary TV — not advancing after error');
      return;
    }
    
    const latestRoom = roomRef.current;
    if (latestRoom) {
      try {
        const id = typeof window !== 'undefined' ? localStorage.getItem('tv_id') : null;
        await api.advancePlayback(latestRoom.id, id ? { tvId: id } : {});
        tvLog('[tv] /advance succeeded after error');
        setTimeout(() => setError(''), 3000);
      } catch (err) {
        console.error('[tv] Failed to advance after error:', err);
      }
    }
  }, []);

  /**
   * Handle video ended event - stable callback for both addEventListener and onEnded prop
   */
  const handleEnded = useCallback(async () => {
    tvLog('[tv] onEnded fired');
    
    // Prevent double-firing (both addEventListener and onEnded prop might fire)
    if (isAdvancingRef.current) {
      tvLog('[tv] onEnded already processing, ignoring duplicate event');
      return;
    }
    
    // Use refs to get latest values (not closure values)
    const latestRoom = roomRef.current;
    const latestCurrentSong = currentSongRef.current;
    const playingQueueItemId = playingQueueItemIdRef.current;
    
    if (!latestRoom) {
      console.warn('[tv] onEnded fired but no room');
      return;
    }
    
    // CRITICAL: Verify that the ended video matches the DB's current song
    // This prevents marking wrong songs as completed when video element is out of sync
    if (latestCurrentSong && playingQueueItemId !== latestCurrentSong.id) {
      console.warn('[tv] onEnded fired but video element is playing different song:', {
        playingQueueItemId,
        currentSongId: latestCurrentSong.id,
        message: 'Ignoring onEnded - video element out of sync with DB'
      });
      return;
    }

    // Only primary TV advances — secondaries follow via Realtime
    if (!isPrimaryTVRef.current) {
      tvLog('[tv] Secondary TV onEnded — waiting for primary to advance');
      return;
    }
    
    // Mark as processing to prevent double-firing
    isAdvancingRef.current = true;
    
    tvLog('[tv] onEnded verified - calling /advance for room:', latestRoom.id, 'queue item:', playingQueueItemId);
    try {
      const id = typeof window !== 'undefined' ? localStorage.getItem('tv_id') : null;
      await api.advancePlayback(latestRoom.id, id ? { tvId: id } : {});
      tvLog('[tv] /advance succeeded');
      playingQueueItemIdRef.current = null;
      currentVideoSrcRef.current = null;
      if (latestRoom.id) {
        await refreshState(latestRoom.id);
      }
    } catch (err: any) {
      console.error('[tv] Failed to advance playback:', err);
      setError('Failed to advance to next song');
    } finally {
      setTimeout(() => {
        isAdvancingRef.current = false;
      }, 500);
    }
  }, [refreshState]);

  /**
   * Video element handling
   * Reloads video when media_url changes (key={media_url} forces remount)
   * Must reload on currentSong.song.media_url change: key={media_url} + effect sets src, load(), play()
   * Prevents unnecessary reloads when the same URL is set repeatedly
   */
  useEffect(() => {
    if (!videoRef.current) {
      tvLog('[tv] Video effect: no video ref');
      return;
    }
    if (!currentSong?.song?.media_url) {
      tvLog('[tv] Video effect: no media_url');
      return;
    }

    const video = videoRef.current;
    const mediaUrl = currentSong.song.media_url;
    const queueItemId = currentSong.id;

    // Only reload if the URL OR queue item ID actually changed
    // This ensures we reload when a different queue item (even with same media_url) becomes current
    // Also reload if playingQueueItemIdRef is null (after advance, before new song starts)
    if (currentVideoSrcRef.current === mediaUrl && playingQueueItemIdRef.current === queueItemId && playingQueueItemIdRef.current !== null) {
      tvLog('[tv] Video URL and queue item ID unchanged, skipping reload:', mediaUrl, queueItemId);
      return;
    }

    // Preserve current volume before reload (important for iOS)
    const currentVolume = video.volume;
    // Secondary TVs must stay muted (HTML5 path)
    const wasMuted = !isPrimaryTVRef.current;

    // Update tracked URL and queue item ID, then reload
    tvLog('[tv] set video src:', mediaUrl, 'for queue item:', queueItemId);
    currentVideoSrcRef.current = mediaUrl;
    playingQueueItemIdRef.current = queueItemId;
    // Reset time tracking when new video loads
    setCurrentTime(0);
    setDuration(0);
    video.src = mediaUrl;
    
    // Restore volume BEFORE load() to prevent iOS from resetting it
    video.volume = currentVolume;
    video.muted = wasMuted;
    
    video.load();
    // Note: play() is called in handleLoadedData when video is ready

    const handleLoadedData = () => {
      const currentVideo = videoRef.current;
      if (!currentVideo) return;
      
      // Restore volume again after load (iOS sometimes resets it)
      currentVideo.volume = currentVolume;
      currentVideo.muted = wasMuted;
      
      tvLog('[tv] Video loaded, attempting to play for queue item:', queueItemId, 'volume:', currentVolume, 'muted:', wasMuted);
      // After media_url change: set video.src, load(), attempt play()
      // Use setTimeout to ensure video is fully ready (fixes autoplay timing issue)
      setTimeout(() => {
        // v4.7.1: Check lock to prevent race with manual play/pause button
        if (playbackLockRef.current) {
          tvLog('[tv] Skipping auto-play, playback operation in progress');
          return;
        }
        playbackLockRef.current = true;
        currentVideo.play().then(() => {
          tvLog('[tv] Play() succeeded for queue item:', queueItemId);
          // Mark this queue item as the one actually playing
          playingQueueItemIdRef.current = queueItemId;
          // Final volume restore after playback starts (for iOS)
          currentVideo.volume = currentVolume;
          currentVideo.muted = wasMuted;
        }).catch((err: any) => {
          console.error('[tv] Failed to play video:', err);
          if (err.name === 'NotAllowedError') {
            // Autoplay blocked - show overlay requiring one click then retry play()
            tvLog('[tv] Autoplay blocked - showing user interaction overlay');
            setNeedsUserInteraction(true);
            setHasUserInteracted(false);
          } else {
            setError(`Failed to play video: ${err.message}`);
            // On playback error, skip to next song
            if (room && isPrimaryTVRef.current) {
              const id = typeof window !== 'undefined' ? localStorage.getItem('tv_id') : null;
              api.advancePlayback(room.id, id ? { tvId: id } : {}).catch(console.error);
            }
          }
        }).finally(() => {
          playbackLockRef.current = false; // Release lock
        });
      }, 100); // Small delay to ensure video element is ready
    };

    const handlePlay = () => {
      const currentVideo = videoRef.current;
      if (!currentVideo) return;
      
      tvLog('Video started playing');
      setIsPlaying(true);
      setNeedsUserInteraction(false);
      setError('');
      // Update current time immediately when play starts
      setCurrentTime(currentVideo.currentTime);
      // Ensure volume is still correct after play starts (iOS safeguard)
      currentVideo.volume = currentVolume;
      currentVideo.muted = wasMuted;
      // Hide controls after starting to play
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      controlsTimeoutRef.current = setTimeout(() => {
        setShowControls(false);
      }, 3000);
    };

    const handlePause = () => {
      const currentVideo = videoRef.current;
      if (!currentVideo) return;
      
      tvLog('Video paused');
      setIsPlaying(false);
      // Update current time when paused
      setCurrentTime(currentVideo.currentTime);
    };

    // Use the stable handleEnded callback from useCallback
    // Also attach via onEnded prop for reliability (React manages this internally)
    // This ensures the event fires even if the element is remounted
    video.onended = handleEnded;

    const handleError = async (e: any) => {
      console.error('[tv] Video error:', e);
      setError('Video playback error - skipping to next song');
      
      const latestRoom = roomRef.current;
      if (latestRoom && isPrimaryTVRef.current) {
        try {
          const id = typeof window !== 'undefined' ? localStorage.getItem('tv_id') : null;
          await api.advancePlayback(latestRoom.id, id ? { tvId: id } : {});
          tvLog('[tv] /advance succeeded after error');
        } catch (err) {
          console.error('[tv] Failed to advance after error:', err);
        }
      }
    };

    const handleLoadedMetadata = () => {
      const currentVideo = videoRef.current;
      if (currentVideo) {
        setDuration(currentVideo.duration);
        const offset = seekOffsetRef.current;
        if (offset > 2 && currentVideo.duration && offset < currentVideo.duration - 1) {
          currentVideo.currentTime = offset;
          tvLog('[tv] HTML5 seeked to', offset, 's for multi-TV sync');
        }
      }
    };

    video.addEventListener('loadeddata', handleLoadedData);
    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('play', handlePlay);
    video.addEventListener('pause', handlePause);
    video.addEventListener('ended', handleEnded);
    video.addEventListener('error', handleError);
    
    tvLog('[tv] Video event listeners attached, currentSong:', currentSong?.id);

    // Set volume
    video.volume = volume;

    // Handle fullscreen changes
    const handleFullscreenChange = () => {
      setIsFullscreen(
        !!(document.fullscreenElement ||
          (document as any).webkitFullscreenElement ||
          (document as any).mozFullScreenElement)
      );
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('mozfullscreenchange', handleFullscreenChange);

    return () => {
      video.removeEventListener('loadeddata', handleLoadedData);
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('timeupdate', handleTimeUpdate);
      // Note: onTimeUpdate prop is handled by React, no need to remove
      video.removeEventListener('play', handlePlay);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('error', handleError);
      // Clear onEnded prop handler
      video.onended = null;
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('mozfullscreenchange', handleFullscreenChange);
    };
  }, [currentSong?.id, currentSong?.song?.media_url, room, volume, handleEnded, handleTimeUpdate]);

  // Mouse movement to show controls — skip on stable (no title overlay path)
  useEffect(() => {
    if (tvProfile === 'stable') return;
    const handleMouseMove = () => {
      setShowControls(true);
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      controlsTimeoutRef.current = setTimeout(() => {
        setShowControls(false);
      }, 3000);
    };

    window.addEventListener('mousemove', handleMouseMove);
    return () => window.removeEventListener('mousemove', handleMouseMove);
  }, [tvProfile]);

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <div>Loading room...</div>
      </div>
    );
  }

  if (error && !currentSong) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh', flexDirection: 'column', gap: '1rem', padding: '2rem', textAlign: 'center' }}>
        <div style={{ fontSize: '1.5rem', color: '#e00', marginBottom: '1rem' }}>{error}</div>
        {/* Phase 1: Go Home button for expired rooms */}
        {showGoHomeButton ? (
          <a
            href="/"
            style={{
              display: 'inline-block',
              padding: '1rem 2rem',
              background: '#0070f3',
              color: 'white',
              textDecoration: 'none',
              borderRadius: '8px',
              fontSize: '1.1rem',
              fontWeight: 'bold',
              boxShadow: '0 4px 12px rgba(0, 112, 243, 0.3)',
              transition: 'all 0.3s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = '#0051cc';
              e.currentTarget.style.transform = 'scale(1.05)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = '#0070f3';
              e.currentTarget.style.transform = 'scale(1)';
            }}
          >
            Go Home
          </a>
        ) : (
          <button 
            onClick={() => room && loadRoom(room.id)}
            style={{
              padding: '1rem 2rem',
              background: '#0070f3',
              color: 'white',
              border: 'none',
              borderRadius: '8px',
              fontSize: '1.1rem',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            Retry
          </button>
        )}
      </div>
    );
  }

  if (!room) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <div>Room not found</div>
      </div>
    );
  }

  // Check if current song is YouTube (v4.0)
  const isYouTubeSong = currentSong?.source_type === 'youtube' && currentSong?.youtube_url;
  
  return (
    <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#000', overflow: 'hidden' }}>
      {/* Video Container - Full screen */}
      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' }}>
        {/* YouTube Player (v4.0 Commercial Mode) */}
        {isYouTubeSong && currentSong?.youtube_url && (
          <YouTubePlayer
            ref={youtubePlayerRef}
            videoUrl={currentSong.youtube_url}
            onReady={() => {
              playingQueueItemIdRef.current = currentSong.id;
              tvLog('[TV] YouTube player ready, tracking queue item:', currentSong.id);
              // Secondary: conform to held anchor, or fetch last anchor for late-join
              if (!isPrimaryTVRef.current) {
                if (!followerSyncedRef.current) {
                  youtubePlayerRef.current?.pause();
                }
                if (anchorRef.current) {
                  conformToAnchor();
                } else if (room?.id) {
                  fetchLastPlayhead(room.id).then((p) => {
                    if (isPrimaryTVRef.current || !p) return;
                    applyAnchor(p);
                  });
                }
              }
            }}
            onEnded={isPrimaryTV ? handleEnded : undefined}
            onError={(code) => {
              console.error('[TV] YouTube error:', code);
              if (isPrimaryTVRef.current) handlePlaybackError();
            }}
            onStateChange={(state) => {
              ytPlayerStateRef.current = state;
              if (state === 1) setIsPlaying(true);
              else if (state === 2 || state === 0) setIsPlaying(false);
              // Primary: play/pause transitions → pause anchor / scheduled resume
              if (isPrimaryTVRef.current && (state === 1 || state === 2)) {
                handlePrimaryPlayStateChange(state === 1);
              }
              // If secondary somehow starts playing before sync, force pause
              if (
                !isPrimaryTVRef.current &&
                !followerSyncedRef.current &&
                state === 1
              ) {
                youtubePlayerRef.current?.pause();
              }
            }}
            onTimeUpdate={(current, dur) => {
              if (Number.isFinite(current)) {
                playerTimeRef.current = current;
              }
              if (Number.isFinite(dur) && dur > 0) {
                playerDurationRef.current = dur;
              }
              // Primary: first advancing tick posts song-start anchor
              if (isPrimaryTVRef.current && Number.isFinite(current)) {
                handlePrimaryTick(current);
              }
              // Stable (either role): skip per-tick UI state. Refs + ticks already ran.
              if (tvProfileRef.current === 'stable') return;
              // Secondaries render no transport bar — skip per-tick re-render (refs above still updated)
              if (!isPrimaryTVRef.current) return;
              // Throttle React state updates — full TV tree re-render every 250ms kills Smart TVs
              const now = Date.now();
              if (now - lastUiTimeUpdateRef.current < 1000) return;
              lastUiTimeUpdateRef.current = now;
              if (Number.isFinite(current)) setCurrentTime(current);
              if (Number.isFinite(dur) && dur > 0) setDuration(dur);
            }}
            autoPlay={isPrimaryTV}
            muted={!isPrimaryTV}
            controls={false}
            startAtSeconds={seekOffsetSeconds}
            width="100%"
            height="100%"
          />
        )}
        
        {/* HTML5 Video Player (v3.5 Database Mode) */}
        {!isYouTubeSong && (
          <video
            key={`${currentSong?.id || 'no-video'}-${currentSong?.song?.media_url || ''}`}
            ref={videoRef}
            autoPlay={isPrimaryTV}
            playsInline
            muted={!isPrimaryTV}
            controls={false}
            onEnded={isPrimaryTV ? handleEnded : undefined}
            onTimeUpdate={handleTimeUpdate}
            onLoadedData={() => {
              if (isPrimaryTVRef.current) return;
              if (!followerSyncedRef.current) {
                videoRef.current?.pause();
              }
              if (anchorRef.current) {
                conformToAnchor();
              } else if (room?.id) {
                fetchLastPlayhead(room.id).then((p) => {
                  if (isPrimaryTVRef.current || !p) return;
                  applyAnchor(p);
                });
              }
            }}
            onPlay={() => {
              if (isPrimaryTVRef.current) {
                handlePrimaryPlayStateChange(true);
                return;
              }
              if (!followerSyncedRef.current && videoRef.current) {
                videoRef.current.pause();
              }
            }}
            onPause={() => {
              if (isPrimaryTVRef.current) {
                handlePrimaryPlayStateChange(false);
              }
            }}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              pointerEvents: isPrimaryTV ? 'auto' : 'none',
              visibility: !isPrimaryTV && !followerSynced ? 'hidden' : 'visible',
            }}
          />
        )}

      {/* Secondary: black until matched with main (prefer blank over wrong position) */}
      {!isPrimaryTV && !followerSynced && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: '#000',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1500,
            color: '#888',
            fontSize: '1.25rem',
          }}
        >
          Syncing with main display…
        </div>
      )}

      {/* User Interaction Overlay (for autoplay) */}
      {needsUserInteraction && !hasUserInteracted && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0,0,0,0.8)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            zIndex: 2000,
          }}
          onClick={async () => {
            if (videoRef.current && !playbackLockRef.current) {
              playbackLockRef.current = true; // v4.7.1: Lock to prevent race conditions
              try {
                tvLog('[tv] User interaction - retrying play()');
                await videoRef.current.play();
                tvLog('[tv] Play() succeeded after user interaction');
                setHasUserInteracted(true);
                setNeedsUserInteraction(false);
              } catch (err) {
                console.error('[tv] Failed to play after user interaction:', err);
              } finally {
                playbackLockRef.current = false; // Release lock
              }
            }
          }}
        >
          <button
            style={{
              fontSize: '2rem',
              padding: '1rem 2rem',
              background: '#fff',
              color: '#000',
              border: 'none',
              borderRadius: '8px',
              cursor: 'pointer',
            }}
          >
            ▶ Play
          </button>
        </div>
      )}

      {/* TV Mode Badge - Top middle (v4.3): single dropdown for Primary/Secondary */}
      {appConfig.commercialMode && (
        <div
          style={{
            position: 'absolute',
            top: '1rem',
            left: '50%',
            transform: 'translateX(-50%)',
            background: isPrimaryTV
              ? 'linear-gradient(135deg, rgba(0, 255, 0, 0.9), rgba(0, 200, 0, 0.9))'
              : 'linear-gradient(135deg, rgba(100, 100, 100, 0.9), rgba(60, 60, 60, 0.9))',
            color: 'white',
            padding: '0.4rem 0.75rem',
            borderRadius: '8px',
            fontSize: '0.9rem',
            fontWeight: 'bold',
            zIndex: 1100,
            boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          }}
        >
          {room && tvId && room.host_id ? (() => {
            const connectedTvs = (room as any).connected_tv_ids || [];
            const hasOtherTvs = connectedTvs.length > 1;
            return (
              <select
                value={isPrimaryTV ? 'primary' : 'secondary'}
                onChange={async (e) => {
                  const newMode = e.target.value;
                  if (newMode === (isPrimaryTV ? 'primary' : 'secondary')) return;

                  try {
                    const hostId = room.host_id;
                    if (!hostId) {
                      alert('Room host not found');
                      return;
                    }

                    if (newMode === 'primary') {
                      const res = await fetch(`/api/rooms/${room.id}/set-primary-tv`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ user_id: hostId, tv_id: tvId }),
                      });
                      if (!res.ok) {
                        const err = await res.json().catch(() => ({}));
                        throw new Error(err.error || 'Failed to set primary TV');
                      }
                    } else {
                      if (!hasOtherTvs) {
                        alert('Cannot switch to secondary: No other TVs connected. Connect another TV first.');
                        return;
                      }
                      const otherTv = connectedTvs.find((id: string) => id !== tvId);
                      if (otherTv) {
                        const res = await fetch(`/api/rooms/${room.id}/set-primary-tv`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ user_id: hostId, tv_id: otherTv }),
                        });
                        if (!res.ok) {
                          const err = await res.json().catch(() => ({}));
                          throw new Error(err.error || 'Failed to set primary TV');
                        }
                      }
                    }
                  } catch (err: any) {
                    console.error('[tv] Failed to change TV mode:', err);
                    alert(err.message || 'Failed to change TV mode');
                  }
                }}
                style={{
                  padding: '0.2rem 0.4rem',
                  borderRadius: '6px',
                  border: '1px solid rgba(255, 255, 255, 0.5)',
                  background: 'rgba(255, 255, 255, 0.2)',
                  color: 'white',
                  fontSize: '0.85rem',
                  fontWeight: 'bold',
                  cursor: 'pointer',
                  appearance: 'none',
                  WebkitAppearance: 'none',
                  backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='white' d='M6 8L2 4h8z'/%3E%3C/svg%3E")`,
                  backgroundRepeat: 'no-repeat',
                  backgroundPosition: 'right 0.35rem center',
                  paddingRight: '1.5rem',
                }}
              >
                <option value="primary" style={{ color: '#333' }}>🔊 Primary (Audio)</option>
                <option value="secondary" style={{ color: '#333' }} disabled={!hasOtherTvs}>
                  📺 Secondary {!hasOtherTvs ? '(Need another TV)' : '(No Audio)'}
                </option>
              </select>
            );
          })() : (
            <span style={{ fontSize: '0.85rem' }}>
              {isPrimaryTV ? '🔊 Primary (Audio)' : '📺 Secondary (No Audio)'}
            </span>
          )}
        </div>
      )}

      {/* Song Title and User Name - Below badge */}
      {showControls && currentSong && !needsUserInteraction && (
        <div
          style={{
            position: 'absolute',
            top: appConfig.commercialMode ? '2.75rem' : '1rem',
            left: '1rem',
            background: 'linear-gradient(to bottom, rgba(0,0,0,0.7), transparent)',
            padding: '0.75rem 1rem',
            borderRadius: '8px',
            zIndex: 1000,
            maxWidth: 'calc(100% - 2rem)',
          }}
        >
          {currentSong && (
            <div style={{ color: 'white' }}>
              <div style={{ fontSize: '1.1rem', fontWeight: 'bold', lineHeight: '1.3', marginBottom: '0.25rem' }}>
                {currentSong.title || 'Unknown Song'}
              </div>
              <div style={{ fontSize: '0.9rem', opacity: 0.85 }}>
                {currentSong.user_name || 'Guest'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Up Next banner — flying marquee on full; static pill on stable */}
      {showUpNextBanner && upNext && (
        tvProfile === 'stable' ? (
          <div className="kara-tv-static-banner">
            <div className="kara-tv-static-pill kara-tv-static-pill--upnext">
              <span style={{ textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 900 }}>UP NEXT:</span>
              <span>{upNext.title || 'Unknown Song'}</span>
              <span>·</span>
              <span>{upNext.user_name || 'Guest'}</span>
            </div>
          </div>
        ) : (
          <div
            className="kara-upnext-track"
            style={{
              position: 'absolute',
              top: '1.25rem',
              left: 0,
              right: 0,
              zIndex: 3500,
              pointerEvents: 'none',
            }}
          >
            <div key={`upnext-${upNext.id}`} className="kara-upnext-marquee">
              <div className="kara-upnext-pill">
                <span style={{ fontSize: '2rem' }}>🎵</span>
                <span style={{ textTransform: 'uppercase', letterSpacing: '0.1em', fontWeight: 900 }}>UP NEXT:</span>
                <span>{upNext.title || 'Unknown Song'}</span>
                <span style={{ fontSize: '1.8rem' }}>👤</span>
                <span>{upNext.user_name || 'Guest'}</span>
              </div>
            </div>
          </div>
        )
      )}

      {/* Singer intro — flying 3× on full; static pill (8s timer) on stable */}
      {showIntroBanner && currentSong && (
        tvProfile === 'stable' ? (
          <div className="kara-tv-static-banner">
            <div className="kara-tv-static-pill kara-tv-static-pill--intro">
              <span style={{ textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 900 }}>NOW PLAYING</span>
              <span>{currentSong.title || 'Unknown Song'}</span>
              <span>·</span>
              <span>{currentSong.user_name || 'Guest'}</span>
            </div>
          </div>
        ) : (
          <div
            className="kara-intro-track"
            style={{
              position: 'absolute',
              top: '1.25rem',
              left: 0,
              right: 0,
              zIndex: 3500,
              pointerEvents: 'none',
            }}
          >
            <div
              key={`intro-${currentSong.id}`}
              className="kara-intro-marquee"
              onAnimationEnd={() => setShowIntroBanner(false)}
            >
              <div className="kara-intro-pill">
                <span style={{ textTransform: 'uppercase', letterSpacing: '0.1em', fontWeight: 900 }}>NOW PLAYING</span>
                <span>{currentSong.title || 'Unknown Song'}</span>
                <span style={{ fontSize: '1.8rem' }}>👤</span>
                <span>{currentSong.user_name || 'Guest'}</span>
              </div>
            </div>
          </div>
        )
      )}

      {/* Primary transport bar — full profile only (host remote pause still works on stable) */}
      {isPrimaryTV && currentSong && !needsUserInteraction && tvProfile !== 'stable' && (
        <div
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            right: 0,
            background: 'linear-gradient(to top, rgba(0,0,0,0.85), rgba(0,0,0,0.45) 70%, transparent)',
            padding: '0.5rem 0.75rem 0.65rem',
            zIndex: 1000,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            {/* Play/Pause — reuses existing primary pause/resume anchor paths via player events */}
            <button
              type="button"
              aria-label={isPlaying ? 'Pause' : 'Play'}
              onClick={async () => {
                if (playbackLockRef.current) return;
                playbackLockRef.current = true;
                try {
                  if (isYouTubeSong && youtubePlayerRef.current) {
                    const state = youtubePlayerRef.current.getPlayerState();
                    if (state === 1) {
                      youtubePlayerRef.current.pause();
                    } else {
                      youtubePlayerRef.current.play();
                    }
                  } else if (videoRef.current) {
                    const video = videoRef.current;
                    if (video.paused) {
                      await video.play();
                      setIsPlaying(true);
                    } else {
                      video.pause();
                      setIsPlaying(false);
                    }
                  }
                } catch (err) {
                  console.error('[tv] Play/pause failed:', err);
                } finally {
                  playbackLockRef.current = false;
                }
              }}
              style={{
                fontSize: '1.35rem',
                width: '32px',
                height: '32px',
                background: 'transparent',
                color: 'white',
                border: 'none',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: '50%',
                flexShrink: 0,
              }}
            >
              {isPlaying ? '⏸' : '▶'}
            </button>

            <button
              type="button"
              aria-label="Skip back 10 seconds"
              onClick={() => seekPrimary(currentTime - 10)}
              style={{
                fontSize: '0.85rem',
                padding: '0.25rem 0.45rem',
                background: 'rgba(255,255,255,0.15)',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              −10s
            </button>

            <button
              type="button"
              aria-label="Skip forward 10 seconds"
              onClick={() => seekPrimary(currentTime + 10)}
              style={{
                fontSize: '0.85rem',
                padding: '0.25rem 0.45rem',
                background: 'rgba(255,255,255,0.15)',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              +10s
            </button>

            <button
              type="button"
              onClick={handleManualAdvance}
              disabled={!currentSong && queue.length === 0}
              style={{
                fontSize: '0.9rem',
                padding: '0.3rem 0.65rem',
                background: (currentSong || queue.length > 0) ? 'rgba(255,255,255,0.2)' : 'rgba(128,128,128,0.3)',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: (currentSong || queue.length > 0) ? 'pointer' : 'not-allowed',
                flexShrink: 0,
              }}
            >
              ⏭️ Next
            </button>

            {/* HTML5-only volume */}
            {!isYouTubeSong && (
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexShrink: 0 }}
                onMouseEnter={() => setShowVolumeSlider(true)}
                onMouseLeave={() => setShowVolumeSlider(false)}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (videoRef.current) {
                      const newVolume = volume > 0 ? 0 : 1;
                      videoRef.current.volume = newVolume;
                      setVolume(newVolume);
                    }
                  }}
                  style={{
                    fontSize: '1.15rem',
                    background: 'transparent',
                    border: 'none',
                    color: 'white',
                    cursor: 'pointer',
                    width: '32px',
                    height: '32px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {volume === 0 ? '🔇' : volume < 0.5 ? '🔉' : '🔊'}
                </button>
                {showVolumeSlider && (
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={volume}
                    onChange={(e) => {
                      const newVolume = parseFloat(e.target.value);
                      if (videoRef.current) {
                        videoRef.current.volume = newVolume;
                        setVolume(newVolume);
                      }
                    }}
                    style={{ width: '70px' }}
                  />
                )}
              </div>
            )}

            <div
              style={{
                color: 'white',
                fontSize: '0.85rem',
                opacity: 0.9,
                whiteSpace: 'nowrap',
                fontFamily: 'monospace',
                flexShrink: 0,
              }}
            >
              {formatTime(currentTime)} / {formatTime(duration)}
            </div>

            {/* Scrubber */}
            <input
              type="range"
              min={0}
              max={duration > 0 ? duration : 0}
              step={0.1}
              value={duration > 0 ? Math.min(currentTime, duration) : 0}
              disabled={!(duration > 0)}
              onChange={(e) => {
                const t = parseFloat(e.target.value);
                if (!Number.isFinite(t)) return;
                seekPrimary(t);
              }}
              style={{
                flex: 1,
                minWidth: '80px',
                accentColor: '#ff0000',
                cursor: duration > 0 ? 'pointer' : 'default',
              }}
            />

            {/* HTML5-only fullscreen */}
            {!isYouTubeSong && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    if (!isFullscreen) {
                      if (videoRef.current?.requestFullscreen) {
                        await videoRef.current.requestFullscreen();
                      } else if ((videoRef.current as any)?.webkitRequestFullscreen) {
                        await (videoRef.current as any).webkitRequestFullscreen();
                      } else if ((videoRef.current as any)?.mozRequestFullScreen) {
                        await (videoRef.current as any).mozRequestFullScreen();
                      }
                    } else if (document.exitFullscreen) {
                      await document.exitFullscreen();
                    } else if ((document as any).webkitExitFullscreen) {
                      await (document as any).webkitExitFullscreen();
                    } else if ((document as any).mozCancelFullScreen) {
                      await (document as any).mozCancelFullScreen();
                    }
                  } catch (err) {
                    console.error('Failed to toggle fullscreen:', err);
                  }
                }}
                style={{
                  fontSize: '1.1rem',
                  padding: '0.35rem',
                  background: 'transparent',
                  border: 'none',
                  color: 'white',
                  cursor: 'pointer',
                  flexShrink: 0,
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {isFullscreen ? '⤓' : '⤢'}
              </button>
            )}
          </div>
        </div>
      )}
      </div>

      {/* QR Code — left side, lower + smaller so it clears song title / badge area */}
      {room && (
        <div
          style={{
            position: 'absolute',
            top: '6.5rem',
            left: '1rem',
            zIndex: 600,
            background: 'rgba(255,255,255,0.95)',
            padding: '0.25rem',
            borderRadius: '6px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.1rem',
            boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          }}
        >
          <div style={{ fontSize: '0.6rem', fontWeight: 'bold', textAlign: 'center', color: '#333', letterSpacing: '0.06em', width: '100%' }}>
            {room.room_code}
          </div>
          <div style={{ width: '100%', display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
            <QRCode url={getQRCodeUrl(room.room_code)} size={48} />
          </div>
        </div>
      )}


      {/* Start Playing Button - centered overlay when queue has songs but nothing playing */}
      {!currentSong && queue.length > 0 && (
        <button
          onClick={async () => {
            if (room) {
              try {
                if (!isPrimaryTVRef.current) {
                  setError('Only primary TV can start playback');
                  return;
                }
                await api.advancePlayback(room.id, getTvAdvanceOpts());
                tvLog('[tv] Manual start triggered');
              } catch (err) {
                console.error('[tv] Failed to start playback:', err);
              }
            }
          }}
          style={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            padding: '2rem 3rem',
            background: tvProfile === 'stable' ? 'rgba(0, 160, 0, 0.95)' : 'rgba(0, 255, 0, 0.3)',
            border: '3px solid #00ff00',
            borderRadius: '16px',
            color: 'white',
            fontSize: '2rem',
            cursor: 'pointer',
            fontWeight: 'bold',
            zIndex: 1000,
            boxShadow: '0 8px 32px rgba(0, 255, 0, 0.3)',
            ...(tvProfile === 'stable' ? {} : { backdropFilter: 'blur(10px)' }),
            transition: 'all 0.3s ease',
          }}
          onMouseEnter={(e) => {
            if (tvProfile === 'stable') return;
            e.currentTarget.style.background = 'rgba(0, 255, 0, 0.5)';
            e.currentTarget.style.transform = 'translate(-50%, -50%) scale(1.05)';
          }}
          onMouseLeave={(e) => {
            if (tvProfile === 'stable') return;
            e.currentTarget.style.background = 'rgba(0, 255, 0, 0.3)';
            e.currentTarget.style.transform = 'translate(-50%, -50%) scale(1)';
          }}
        >
          ▶️ Start Playing
        </button>
      )}

      {/* Error Display */}
      {error && (
        <div
          style={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            background: 'rgba(255,0,0,0.9)',
            color: 'white',
            padding: '2rem',
            borderRadius: '8px',
            zIndex: 2000,
            maxWidth: '90%',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '1rem',
          }}
        >
          <div style={{ fontSize: '1.5rem' }}>{error}</div>
          {/* Phase 1: Go Home button for expired rooms */}
          {showGoHomeButton && (
            <a
              href="/"
              style={{
                display: 'inline-block',
                padding: '1rem 2rem',
                background: '#0070f3',
                color: 'white',
                textDecoration: 'none',
                borderRadius: '8px',
                fontSize: '1.1rem',
                fontWeight: 'bold',
                boxShadow: '0 4px 12px rgba(0, 112, 243, 0.3)',
                transition: 'all 0.3s ease',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = '#0051cc';
                e.currentTarget.style.transform = 'scale(1.05)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = '#0070f3';
                e.currentTarget.style.transform = 'scale(1)';
              }}
            >
              Go Home
            </a>
          )}
        </div>
      )}
    </div>
  );
}

export default function TVModePage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <TVModePageContent />
    </Suspense>
  );
}
