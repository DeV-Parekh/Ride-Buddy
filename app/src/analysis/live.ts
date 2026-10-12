import type { LiveMetrics, Placement } from '@/engine/types';
import type { Settings } from '@/data/settings';

/** Keep-awake on the live screen (research D-B): by default only when mounted, where the rider can see it. */
export function shouldKeepAwake(setting: Settings['keepScreenOnDuringRide'], placement: Placement | null, declared: Settings['defaultPlacement']): boolean {
  if (setting === 'on') return true;
  if (setting === 'off') return false;
  const effective = placement && placement !== 'UNKNOWN' ? placement : declared === 'AUTO' ? null : declared;
  return effective === 'MOUNTED';
}

/** Pocket/bag riders see recording health first; mounted riders see the speed dashboard first (research §7.4). */
export function liveLayout(placement: Placement | null, declared: Settings['defaultPlacement']): 'pocket' | 'mounted' {
  const effective = placement && placement !== 'UNKNOWN' ? placement : declared;
  return effective === 'MOUNTED' ? 'mounted' : 'pocket';
}

export function gnssWord(g: LiveMetrics['gnss'] | null | undefined): { word: 'FIX' | 'WEAK' | 'NO FIX'; tone: 'ok' | 'warn' | 'danger' } {
  if (!g || g.status === 'NO_FIX') return { word: 'NO FIX', tone: 'danger' };
  if (g.status === 'STALE' || (g.hAccM != null && g.hAccM > 20)) return { word: 'WEAK', tone: 'warn' };
  return { word: 'FIX', tone: 'ok' };
}

/** The lean label under the arc (CONTRACTS §3.3). */
export function liveLeanLabel(m: Pick<LiveMetrics, 'leanMethod'> | null): string {
  return m?.leanMethod === 'ATTITUDE' ? 'bike lean' : 'effective lean (bike + rider)';
}

/** Sunlight scheme decision: `auto` follows the screen brightness (≥ 0.9 = likely full sun with auto-brightness). */
export function sunlightActive(mode: Settings['sunlightMode'], brightness: number | null, manualToggle: boolean | null): boolean {
  if (manualToggle !== null) return manualToggle;
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return brightness !== null && brightness >= 0.9;
}

/**
 * Lean comes from speed × turn rate (core LeanModel, CONTRACTS §3.3), not from how the phone is tilted: in a pocket
 * the phone sits at any angle. Core reports it only from LeanModel.MIN_SPEED_MPS = 4 m/s (14.4 km/h, shown as 15).
 */
export const LEAN_MIN_SPEED_MPS = 4;

/** Why the lean dial is idle, in plain words, or null when lean is live. Shown on the dial so it never looks broken. */
export function leanWaitingText(m: Pick<LiveMetrics, 'leanRad' | 'gnss' | 'speedMps' | 'state'> | null, units: 'metric' | 'imperial'): string | null {
  if (m?.leanRad.value != null) return null;
  if (m?.state === 'PAUSED') return 'Paused';
  const min = units === 'metric' ? '15 km/h' : '9 mph';
  if (!m || m.gnss.status === 'NO_FIX') return `Waiting for GPS · lean shows above ${min}`;
  return `Lean shows once you ride above ${min}`;
}
