/**
 * Same road vs the rider's own earlier runs (A3, CONTRACTS §5.6) as shown in the app. Pure and unit-tested.
 *
 * Rules (binding, PHASE2_PLAN §3.4 rule 1 + CONTRACTS §5.6): a change is named only where core flagged it (HIGHER /
 * LOWER: beyond 2σ, both values ≥ medium); NO_CLEAR_CHANGE reads "no clear change"; NOT_COMPARABLE reads "can't
 * compare" and is never shown as "no change". No run times, no stretch durations, no "fastest", no ranking: earlier
 * runs are listed newest first by date, corners in this ride's order.
 */
import { BRAKING_PATTERN_TEXT } from '@/analysis/dataQuality';
import type { BrakingPattern, SameRoadChange, SameRoadComparison, SameRoadCorner, SameRoadResult, SameRoadRun } from '@/engine/types';
import { displayMeasured, type MeasuredDisplay } from '@/format/confidence';
import { formatShortDate, localParts } from '@/format/time';
import { formatDistance, formatG, formatNumber, formatSpeed, toDeg, type Formatted, type Units } from '@/format/units';

export type MetricKey =
  | 'entrySpeedMps'
  | 'apexSpeedMps'
  | 'exitSpeedMps'
  | 'apexToEntrySpeedRatio'
  | 'maxLeanRad'
  | 'maxBikeLeanRad'
  | 'maxDecelMps2'
  | 'exitAccelMps2'
  | 'smoothnessScore';

interface MetricDef {
  key: MetricKey;
  label: string;
  format: (v: number, units: Units) => Formatted;
  /** The size of a delta in display units (always ≥ 0). */
  formatDelta: (d: number, units: Units) => Formatted;
}

const speedDelta = (d: number, units: Units) => formatSpeed(Math.abs(d), units);
const deg = (v: number): Formatted => ({ value: `${Math.round(Math.abs(toDeg(v)))}°`, unit: '' });
const pct = (v: number): Formatted => ({ value: formatNumber(v * 100, 0), unit: '%' });

export const METRICS: readonly MetricDef[] = [
  { key: 'entrySpeedMps', label: 'Entry speed', format: (v, u) => formatSpeed(v, u), formatDelta: speedDelta },
  // CONTRACTS v1.9.1: `apexSpeedMps` compares the corners' slowest speed (a long arc has no single apex point).
  { key: 'apexSpeedMps', label: 'Lowest speed in the corner', format: (v, u) => formatSpeed(v, u), formatDelta: speedDelta },
  { key: 'exitSpeedMps', label: 'Exit speed', format: (v, u) => formatSpeed(v, u), formatDelta: speedDelta },
  {
    key: 'apexToEntrySpeedRatio',
    label: 'Lowest speed as % of entry',
    format: pct,
    formatDelta: (d) => ({ value: formatNumber(Math.abs(d) * 100, 0), unit: '%-pts' }),
  },
  { key: 'maxBikeLeanRad', label: 'Max bike lean', format: deg, formatDelta: (d) => deg(d) },
  { key: 'maxLeanRad', label: 'Max effective lean', format: deg, formatDelta: (d) => deg(d) },
  { key: 'maxDecelMps2', label: 'Strongest braking', format: (v) => formatG(v), formatDelta: (d) => formatG(d) },
  { key: 'exitAccelMps2', label: 'Exit drive', format: (v) => formatG(v), formatDelta: (d) => formatG(d) },
  {
    key: 'smoothnessScore',
    label: 'Smoothness',
    format: (v) => ({ value: formatNumber(v, 0), unit: 'pts' }),
    formatDelta: (d) => ({ value: formatNumber(Math.abs(d), 0), unit: 'pts' }),
  },
];

export const NOT_COMPARABLE_TEXT = 'can’t compare';
export const NOT_COMPARABLE_REASON = 'a value or its ± is missing on one of the runs';

export interface MetricView {
  key: MetricKey;
  label: string;
  status: 'higher' | 'lower' | 'no_clear_change' | 'cant_compare';
  /** "higher", "lower", "no clear change" or "can't compare" — never "no change". */
  word: string;
  current: MeasuredDisplay;
  previous: MeasuredDisplay;
  /** Only for a flagged change: "by 7 km/h (± 1 km/h)". */
  deltaText: string | null;
  reason: string | null;
}

const STATUS: Record<SameRoadChange, { status: MetricView['status']; word: string }> = {
  HIGHER: { status: 'higher', word: 'higher' },
  LOWER: { status: 'lower', word: 'lower' },
  NO_CLEAR_CHANGE: { status: 'no_clear_change', word: 'no clear change' },
  NOT_COMPARABLE: { status: 'cant_compare', word: NOT_COMPARABLE_TEXT },
};

export function metricView(def: MetricDef, cmp: SameRoadComparison, units: Units): MetricView {
  const { status, word } = STATUS[cmp.change];
  const f = (v: number) => def.format(v, units);
  const flagged = status === 'higher' || status === 'lower';
  let deltaText: string | null = null;
  if (flagged && cmp.delta != null) {
    const d = def.formatDelta(cmp.delta, units);
    const sd = cmp.deltaSd != null ? def.formatDelta(cmp.deltaSd, units) : null;
    deltaText = `by ${d.value}${d.unit ? ` ${d.unit}` : ''}${sd ? ` (± ${sd.value}${sd.unit ? ` ${sd.unit}` : ''})` : ''}`;
  }
  return {
    key: def.key,
    label: def.label,
    status,
    word,
    current: displayMeasured(`${def.label} this ride`, cmp.current, f, { nullReason: 'not measured' }),
    previous: displayMeasured(`${def.label} earlier run`, cmp.previous, f, { nullReason: 'not measured' }),
    deltaText,
    reason: status === 'cant_compare' ? NOT_COMPARABLE_REASON : status === 'no_clear_change' ? 'within the measurement ± (or a value below medium confidence)' : null,
  };
}

function patternWord(p: BrakingPattern): string {
  return BRAKING_PATTERN_TEXT[p].label.toLowerCase();
}

export function brakingText(b: SameRoadCorner['braking']): { text: string; changed: boolean } {
  if (b.changed) return { text: `Braking changed: ${patternWord(b.current)} (earlier run: ${patternWord(b.previous)})`, changed: true };
  if (b.current === b.previous) return { text: `Braking: ${patternWord(b.current)}, as on the earlier run`, changed: false };
  return { text: `Braking: ${patternWord(b.current)} (earlier: ${patternWord(b.previous)}) — confidence too low to call it a change`, changed: false };
}

export interface CornerMatchView {
  key: string;
  cornerIndex: number;
  title: string;
  confidence: SameRoadCorner['confidence'];
  changed: boolean;
  /** Only the flagged metrics (HIGHER / LOWER). */
  flagged: MetricView[];
  /** Every metric, for the detail toggle. Bike lean is left out when neither run has it. */
  all: MetricView[];
  cantCompareCount: number;
  braking: { text: string; changed: boolean };
}

export function cornerMatchView(c: SameRoadCorner, units: Units): CornerMatchView {
  const hasBikeLean = c.maxBikeLeanRad.current.value != null || c.maxBikeLeanRad.previous.value != null;
  const all = METRICS.filter((m) => m.key !== 'maxBikeLeanRad' || hasBikeLean).map((m) => metricView(m, c[m.key], units));
  const braking = brakingText(c.braking);
  return {
    key: `${c.cornerIndex}-${c.previousCornerIndex}`,
    cornerIndex: c.cornerIndex,
    title: `Corner ${c.cornerIndex + 1} · ${c.direction === 'LEFT' ? 'left' : 'right'}`,
    confidence: c.confidence,
    changed: c.changed,
    flagged: all.filter((m) => m.status === 'higher' || m.status === 'lower'),
    all,
    cantCompareCount: all.filter((m) => m.status === 'cant_compare').length,
    braking,
  };
}

export interface RunView {
  key: string;
  previousRideId: string;
  /** "Earlier run · 28 Sep 2026" (date only: no times, no durations). */
  title: string;
  matchedText: string;
  summaryText: string;
  corners: CornerMatchView[];
}

/** Newest first by the earlier ride's start (time order, never a ranking); unknown dates last, in core's order. */
export function orderRuns(runs: readonly SameRoadRun[]): SameRoadRun[] {
  return runs
    .map((r, i) => ({ r, i, t: r.previousStartedAt ? Date.parse(r.previousStartedAt) : Number.NaN }))
    .sort((a, b) => {
      const an = Number.isNaN(a.t);
      const bn = Number.isNaN(b.t);
      if (an !== bn) return an ? 1 : -1;
      if (!an && b.t !== a.t) return b.t - a.t;
      return a.i - b.i;
    })
    .map((x) => x.r);
}

export function runView(run: SameRoadRun, timezone: string | null, units: Units): RunView {
  const len = formatDistance(run.matchedLengthM, units);
  const corners = [...run.corners].sort((a, b) => a.cornerIndex - b.cornerIndex).map((c) => cornerMatchView(c, units));
  const n = corners.length;
  const changed = run.changedCornerCount;
  return {
    key: run.previousRideId,
    previousRideId: run.previousRideId,
    title: run.previousStartedAt
      ? `Earlier run · ${formatShortDate(run.previousStartedAt, timezone)} ${localParts(run.previousStartedAt, timezone)?.year ?? ''}`.trimEnd()
      : 'Earlier run',
    matchedText: `${len.value} ${len.unit} of the same road, same direction`,
    summaryText:
      n === 0
        ? 'No corners matched on this stretch.'
        : `${n} matched corner${n === 1 ? '' : 's'} · ${changed === 0 ? 'no clear changes' : `${changed} with a clear change`}`,
    corners,
  };
}

export interface SameRoadView {
  runs: RunView[];
  headline: string | null;
}

export function sameRoadView(result: SameRoadResult | null, timezone: string | null, units: Units): SameRoadView {
  const runs = result ? orderRuns(result.runs).map((r) => runView(r, timezone, units)) : [];
  return { runs, headline: sameRoadHeadline(result) };
}

/** The summary line: "Same road as 3 earlier rides", or null when nothing matched. */
export function sameRoadHeadline(result: SameRoadResult | null): string | null {
  const n = result?.runs.length ?? 0;
  if (n === 0) return null;
  return `Same road as ${n} earlier ride${n === 1 ? '' : 's'}`;
}
