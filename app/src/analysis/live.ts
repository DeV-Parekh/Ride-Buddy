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
