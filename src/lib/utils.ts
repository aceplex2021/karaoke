import { v4 as uuidv4 } from 'uuid';

/**
 * Get or create a browser fingerprint (stored in localStorage)
 */
export function getOrCreateFingerprint(): string {
  if (typeof window === 'undefined') {
    return '';
  }

  const storageKey = 'karaoke_fingerprint';
  let fingerprint = localStorage.getItem(storageKey);

  if (!fingerprint) {
    fingerprint = uuidv4();
    localStorage.setItem(storageKey, fingerprint);
  }

  return fingerprint;
}

/**
 * Generate QR code URL for room
 */
export function getQRCodeUrl(roomCode: string): string {
  const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
  return `${baseUrl}/room/${roomCode}`;
}

/**
 * Debounce function - delays execution until after wait time has passed
 * @param func Function to debounce
 * @param wait Wait time in milliseconds
 * @returns Debounced function
 */
export function debounce<T extends (...args: any[]) => any>(
  func: T,
  wait: number
): (...args: Parameters<T>) => void {
  let timeout: NodeJS.Timeout | null = null;
  
  return function executedFunction(...args: Parameters<T>) {
    const later = () => {
      timeout = null;
      func(...args);
    };
    
    if (timeout) {
      clearTimeout(timeout);
    }
    timeout = setTimeout(later, wait);
  };
}

/**
 * Device detection utilities
 * Used for conditional UI rendering based on device type
 */
export function isAndroid(): boolean {
  if (typeof window === 'undefined') return false;
  return /Android/i.test(navigator.userAgent);
}

export function isIOS(): boolean {
  if (typeof window === 'undefined') return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function isIPad(): boolean {
  if (typeof window === 'undefined') return false;
  // iPad detection: check for iPad in user agent, or check for touch + large screen
  const ua = navigator.userAgent;
  const isIPadUA = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIPadUA;
}

export function isMobile(): boolean {
  return isAndroid() || isIOS();
}

export function isDesktop(): boolean {
  return !isMobile();
}

/**
 * Smart TV / streaming stick browsers (Samsung Tizen, Google TV / Streamer,
 * webOS, etc.). These have weak JS heaps and choke on high-rate fetch + YT remounts.
 */
export function isConstrainedTvBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /SMART-TV|SmartTV|Smart TV|Tizen|WebOS|Web0S|CrKey|GoogleTV|Android TV|BRAVIA|ViziOS|HbbTV|TV Safari|AFT[A-Z0-9]|Fire TV|MiBOX|SHIELD Android TV/i.test(
    ua
  );
}

export type TvProfileName = 'full' | 'stable';
export type TvPlatform =
  | 'webos'
  | 'tizen'
  | 'firetv'
  | 'googletv'
  | 'sony'
  | 'unknown-tv'
  | 'desktop';

export type TvProfileInfo = {
  profile: TvProfileName;
  platform: TvPlatform;
  engineMajor: number | null;
  override: boolean;
};

const TV_PROFILE_OVERRIDE_KEY = 'tv_profile_override';

function parseChromeMajor(ua: string): number | null {
  const m = ua.match(/Chrome\/(\d+)/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

function detectTvPlatform(ua: string, constrained: boolean): TvPlatform {
  if (/WebOS|Web0S/i.test(ua)) return 'webos';
  if (/Tizen/i.test(ua)) return 'tizen';
  if (/AFT[A-Z0-9]|Fire TV/i.test(ua)) return 'firetv';
  if (/BRAVIA/i.test(ua)) return 'sony';
  if (/CrKey|GoogleTV|Android TV|SHIELD Android TV/i.test(ua)) return 'googletv';
  if (constrained) return 'unknown-tv';
  return 'desktop';
}

function detectTvProfile(constrained: boolean, engineMajor: number | null): TvProfileName {
  if (!constrained) return 'full';
  if (engineMajor != null && engineMajor >= 108) return 'full';
  return 'stable';
}

/**
 * Per-display TV profile: full (modern) vs stable (old Smart TV).
 * SSR-safe: no window → full. Override: URL ?profile= > localStorage > detection.
 */
export function getTvProfile(): TvProfileInfo {
  if (typeof window === 'undefined') {
    return { profile: 'full', platform: 'desktop', engineMajor: null, override: false };
  }

  const ua = navigator.userAgent || '';
  const constrained = isConstrainedTvBrowser();
  const engineMajor = parseChromeMajor(ua);
  const platform = detectTvPlatform(ua, constrained);
  const detected = detectTvProfile(constrained, engineMajor);

  let urlProfile: TvProfileName | null = null;
  try {
    const p = new URLSearchParams(window.location.search).get('profile');
    if (p === 'stable' || p === 'full') urlProfile = p;
  } catch {
    // ignore
  }

  if (urlProfile) {
    try {
      localStorage.setItem(TV_PROFILE_OVERRIDE_KEY, urlProfile);
    } catch {
      // ignore
    }
    return { profile: urlProfile, platform, engineMajor, override: true };
  }

  try {
    const stored = localStorage.getItem(TV_PROFILE_OVERRIDE_KEY);
    if (stored === 'stable' || stored === 'full') {
      return { profile: stored, platform, engineMajor, override: true };
    }
  } catch {
    // ignore
  }

  return { profile: detected, platform, engineMajor, override: false };
}

/** Module-level helper so TV page, YouTubePlayer, and logs all agree. */
export function isStableTvProfile(): boolean {
  return getTvProfile().profile === 'stable';
}
