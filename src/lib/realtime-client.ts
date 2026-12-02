/**
 * Browser helper: SSE room + playhead stream (Phase B local realtime).
 * Playhead payloads are server-clock anchors (Model 2):
 *   position = anchor.t + (serverNow − anchor.anchorServerMs) / 1000 (playing)
 */
export type AnchorPayload = {
  entryId?: string;
  t: number;              // song seconds at the anchor point
  anchorServerMs: number; // SERVER clock ms at which position was/will be `t`
  paused: boolean;        // true → position frozen at t
  seed?: boolean;         // written by advance route before primary actually starts
  /** Host phone remote pause/resume — primary TV must apply these (normally ignores playhead). */
  hostControl?: boolean;
};

export type RealtimeHandlers = {
  onRoom?: (payload: { roomId: string; event: string; at: number }) => void;
  onPlayhead?: (payload: AnchorPayload) => void;
  onError?: (err: Event) => void;
  onReady?: () => void;
};

export function connectRoomRealtime(roomId: string, handlers: RealtimeHandlers) {
  const url = `/api/realtime/stream?roomId=${encodeURIComponent(roomId)}`;
  const es = new EventSource(url);

  es.addEventListener('ready', () => handlers.onReady?.());
  es.addEventListener('room', (ev) => {
    try {
      handlers.onRoom?.(JSON.parse((ev as MessageEvent).data));
    } catch {
      /* ignore */
    }
  });
  es.addEventListener('playhead', (ev) => {
    // Skip parse work when caller does not care (e.g. primary TV)
    if (!handlers.onPlayhead) return;
    try {
      handlers.onPlayhead(JSON.parse((ev as MessageEvent).data));
    } catch {
      /* ignore */
    }
  });
  es.onerror = (err) => handlers.onError?.(err);

  return () => {
    es.close();
  };
}

/** Drop overlapping playhead POSTs — TV browsers pile up promises. */
let playheadInFlight = false;
let playheadQueued: {
  roomId: string;
  entryId: string;
  t: number;
  paused: boolean;
  resumeAtServerMs?: number;
} | null = null;

const PLAYHEAD_POST_TIMEOUT_MS = 2500;

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Client ↔ server clock offset (ms). 0 until first syncServerClock(). */
let serverClockOffsetMs = 0;

/**
 * Ping /api/realtime/clock 4 times; for each: t0=Date.now(), fetch, t1=Date.now();
 * sample offset = serverMs − (t0+t1)/2 ; keep the sample with the smallest RTT.
 * Call on TV page mount; refresh every 5 min.
 */
export async function syncServerClock(): Promise<void> {
  let bestRtt = Number.POSITIVE_INFINITY;
  let bestOffset: number | null = null;
  for (let i = 0; i < 4; i++) {
    try {
      const t0 = Date.now();
      const res = await fetchWithTimeout(
        '/api/realtime/clock',
        { cache: 'no-store' },
        PLAYHEAD_POST_TIMEOUT_MS
      );
      const t1 = Date.now();
      if (!res.ok) continue;
      const data = await res.json();
      if (typeof data?.serverMs !== 'number') continue;
      const rtt = t1 - t0;
      if (rtt < bestRtt) {
        bestRtt = rtt;
        bestOffset = data.serverMs - (t0 + t1) / 2;
      }
    } catch {
      /* ignore — keep previous offset */
    }
  }
  if (bestOffset != null) {
    serverClockOffsetMs = bestOffset;
  }
}

/** Current server time estimate (Date.now() + best offset; 0 offset until first sync). */
export function serverNow(): number {
  return Date.now() + serverClockOffsetMs;
}

export async function postPlayhead(payload: {
  roomId: string;
  entryId: string;
  t: number;
  paused: boolean;
  resumeAtServerMs?: number;
}) {
  if (playheadInFlight) {
    playheadQueued = payload;
    return;
  }
  playheadInFlight = true;
  try {
    let next: typeof payload | null = payload;
    while (next) {
      const body = next;
      next = null;
      try {
        await fetchWithTimeout(
          '/api/realtime/playhead',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
            keepalive: true,
          },
          PLAYHEAD_POST_TIMEOUT_MS
        );
      } catch {
        /* best-effort — never leave inFlight stuck */
      }
      next = playheadQueued;
      playheadQueued = null;
    }
  } finally {
    playheadInFlight = false;
  }
}

/** Secondary delivery backup when SSE playhead events are dropped. */
export async function fetchLastPlayhead(
  roomId: string
): Promise<AnchorPayload | null> {
  try {
    const res = await fetchWithTimeout(
      `/api/realtime/playhead?roomId=${encodeURIComponent(roomId)}`,
      { cache: 'no-store' },
      PLAYHEAD_POST_TIMEOUT_MS
    );
    if (!res.ok) return null;
    const data = await res.json();
    const p = data?.playhead;
    if (!p || typeof p.t !== 'number') return null;
    return {
      entryId: p.entryId,
      t: p.t,
      paused: Boolean(p.paused),
      anchorServerMs:
        typeof p.anchorServerMs === 'number' ? p.anchorServerMs : Date.now(),
      seed: p.seed === true ? true : undefined,
      hostControl: p.hostControl === true ? true : undefined,
    };
  } catch {
    return null;
  }
}
