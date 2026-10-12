import type { LiveMetrics, MeasuredValue, Placement } from '@/engine/types';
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

/**
 * Which lean the live screen shows (CONTRACTS §3.3 v1.8). Riders compare against bike (chassis) lean — the number
 * on a TFT or in track data — so it leads whenever the engine reports it: MEASURED on a rigid mount, ESTIMATED from
 * effective lean plus this bike's tyres otherwise. Older engines without it fall back to effective lean.
 */
export interface LiveLeanView {
  kind: 'bike-measured' | 'bike-estimated' | 'effective';
  cur: MeasuredValue;
  maxL: MeasuredValue;
  maxR: MeasuredValue;
  /** Effective (bike + rider) lean in rad, shown small beside an estimated bike lean. */
  effectiveRad: number | null;
}

const NONE: MeasuredValue = { value: null, confidence: null, sd: null };

type LeanFields = Pick<LiveMetrics, 'leanRad' | 'maxLeanLeftRad' | 'maxLeanRightRad' | 'bikeLeanRad' | 'bikeLeanMethod' | 'maxBikeLeanLeftRad' | 'maxBikeLeanRightRad'>;

export function liveLeanView(m: LeanFields | null | undefined): LiveLeanView {
  if (!m) return { kind: 'effective', cur: NONE, maxL: NONE, maxR: NONE, effectiveRad: null };
  if (m.bikeLeanRad && m.bikeLeanMethod) {
    return {
      kind: m.bikeLeanMethod === 'MEASURED' ? 'bike-measured' : 'bike-estimated',
      cur: m.bikeLeanRad,
      maxL: m.maxBikeLeanLeftRad ?? NONE,
      maxR: m.maxBikeLeanRightRad ?? NONE,
      effectiveRad: m.leanRad.value,
    };
  }
  return { kind: 'effective', cur: m.leanRad, maxL: m.maxLeanLeftRad, maxR: m.maxLeanRightRad, effectiveRad: m.leanRad.value };
}

const deg = (rad: number) => Math.round(Math.abs((rad * 180) / Math.PI));

/** The line under the lean dial: what the number is and, for an estimate, its ± and the effective lean it came from. */
export function liveLeanNote(v: LiveLeanView): string {
  if (v.kind === 'bike-measured') return 'bike lean · measured on the mount';
  if (v.kind === 'effective') return 'effective lean (bike + rider)';
  const pm = v.cur.sd != null && v.cur.value != null ? ` ±${Math.max(1, deg(v.cur.sd))}°` : '';
  const eff = v.effectiveRad != null ? ` · effective ${deg(v.effectiveRad)}°` : '';
  return `bike lean, estimated${pm}${eff}`;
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
