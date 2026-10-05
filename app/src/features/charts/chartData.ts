import type { BrakingPattern, Corner, EventInfo } from '@/engine/types';
import { G0 } from '@/format/units';

export const PATTERNS: readonly BrakingPattern[] = ['NONE', 'BEFORE_TURN_IN', 'TRAIL_BRAKING', 'MID_CORNER'];

export type CornerSeriesKey = `${'L' | 'R'}_${BrakingPattern}`;

export type CornerDatum = { tMin: number } & Record<CornerSeriesKey, number | null>;

/**
 * Corner chart rows (plan §3.4 rule 4): x = apex time (minutes), y = signed max lean in degrees, right above the axis
 * and left below; one series per side × braking pattern so markers differ by colour (side) and shape (pattern).
 * Corners without a lean value are left out.
 */
export function cornerChartData(corners: readonly Corner[]): CornerDatum[] {
  const empty = Object.fromEntries((['L', 'R'] as const).flatMap((s) => PATTERNS.map((p) => [`${s}_${p}`, null]))) as Record<CornerSeriesKey, number | null>;
  return corners
    .filter((c) => c.maxLeanRad.value != null)
    .map((c) => {
      const deg = ((c.maxLeanRad.value ?? 0) * 180) / Math.PI;
      const side = c.direction === 'LEFT' ? 'L' : 'R';
      return { ...empty, tMin: c.apex.offsetS / 60, [`${side}_${c.braking.pattern}`]: side === 'L' ? -deg : deg };
    })
    .sort((a, b) => a.tMin - b.tMin);
}

export interface EventDatum extends Record<string, unknown> {
  tMin: number;
  braking: number | null;
  accel: number | null;
  brakingInCorner: number | null;
}

/** Braking/acceleration events timeline (plan §3.4 rule 5): x = start (minutes), y = peak in g (braking negative). */
export function eventsChartData(braking: readonly EventInfo[], accel: readonly EventInfo[]): EventDatum[] {
  const rows: EventDatum[] = [
    ...braking.map((e) => ({
      tMin: e.startOffsetS / 60,
      braking: e.inCorner ? null : -Math.abs(e.peakMps2) / G0,
      brakingInCorner: e.inCorner ? -Math.abs(e.peakMps2) / G0 : null,
      accel: null,
    })),
    ...accel.map((e) => ({ tMin: e.startOffsetS / 60, braking: null, brakingInCorner: null, accel: Math.abs(e.peakMps2) / G0 })),
  ];
  return rows.sort((a, b) => a.tMin - b.tMin);
}

/** Lean histogram: seconds per 5° bin, left and right, trimmed to the last non-empty bin (≥ 30°). */
export function leanHistogramRows(left: readonly number[], right: readonly number[], binDeg: number): { fromDeg: number; toDeg: number; leftS: number; rightS: number }[] {
  const n = Math.max(left.length, right.length);
  let last = 0;
  for (let i = 0; i < n; i++) if ((left[i] ?? 0) > 0.5 || (right[i] ?? 0) > 0.5) last = i;
  const count = Math.min(n, Math.max(last + 1, Math.ceil(30 / binDeg)));
  return Array.from({ length: count }, (_, i) => ({ fromDeg: i * binDeg, toDeg: (i + 1) * binDeg, leftS: left[i] ?? 0, rightS: right[i] ?? 0 }));
}
