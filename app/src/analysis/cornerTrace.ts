/**
 * Corner replay and g-g view (A4, CONTRACTS §5.5). Pure model + SVG path builders: the screen computes these once
 * per trace and size (memoised) and the scrub cursor runs on the UI thread, so nothing here runs per frame.
 *
 * Honesty rules: low-confidence samples are drawn as a separate, faded and dashed path; samples without data (`-`
 * or a null value) leave a gap; an ESTIMATED bike lean is labelled "≈ bike lean (est.)" with its ± and the effective
 * lean stays visible; the peak combined acceleration is "acceleration used", never a share of grip.
 */
import { leanMethodLabel } from '@/analysis/dataQuality';
import type { BikeLeanMethod, Corner, CornerTrace, LeanMethod } from '@/engine/types';
import { confidenceShort, displayMeasured, type ConfidenceLevel, type MeasuredDisplay } from '@/format/confidence';
import { convertSpeed, formatG, formatNumber, G0, NO_VALUE, speedUnit, toDeg, type Units } from '@/format/units';

export type SampleConfidence = ConfidenceLevel | null;

export interface ReplayModel {
  n: number;
  dtS: number;
  /** Time of sample 0 relative to the corner's entry, s (negative: the trace starts 3 s before entry). */
  t0RelS: number;
  durationS: number;
  speed: (number | null)[];
  speedUnit: string;
  /** Lean drawn as the main lean line, signed degrees (+ right). Bike lean when the trace has it, else effective. */
  lean: (number | null)[];
  /** Effective lean, signed degrees; always kept visible next to an estimated bike lean (CONTRACTS §3.3). */
  effLean: (number | null)[];
  longG: (number | null)[];
  latG: (number | null)[];
  conf: SampleConfidence[];
  leanLabel: string;
  leanIsBike: boolean;
  leanEstimated: boolean;
  /** "± 3°" for the main lean line (median 1σ of the trace), or null. */
  leanSdText: string | null;
  /** Braking spans as fractional sample indexes, clipped to the trace. */
  braking: { from: number; to: number }[];
  /** Entry, apex and exit as fractional sample indexes (null outside the trace). */
  markers: { key: 'entry' | 'apex' | 'exit'; label: string; at: number }[];
  peak: { at: number | null; display: MeasuredDisplay };
  lowShare: number;
  noDataShare: number;
  overall: SampleConfidence;
}

function confOf(ch: string | undefined): SampleConfidence {
  return ch === 'h' ? 'high' : ch === 'm' ? 'medium' : ch === 'l' ? 'low' : null;
}

function mapCh(xs: readonly (number | null)[], n: number, f: (v: number) => number): (number | null)[] {
  const out: (number | null)[] = new Array<number | null>(n);
  for (let i = 0; i < n; i++) {
    const v = xs[i];
    out[i] = v == null ? null : f(v);
  }
  return out;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function replayModel(
  trace: CornerTrace,
  corner: Pick<Corner, 'entry' | 'apex' | 'exit'>,
  opts: { units: Units; leanMethod: LeanMethod; bikeLeanMethod: BikeLeanMethod | null },
): ReplayModel {
  const n = trace.confidence.length;
  const dt = trace.sampleIntervalS;
  const toIndex = (offsetS: number) => (offsetS - trace.startOffsetS) / dt;
  const conf: SampleConfidence[] = new Array<SampleConfidence>(n);
  let low = 0;
  let none = 0;
  for (let i = 0; i < n; i++) {
    const c = confOf(trace.confidence[i]);
    conf[i] = c;
    if (c === 'low') low++;
    if (c === null) none++;
  }
  const bikeLean = mapCh(trace.bikeLeanRad, n, (v) => r1(toDeg(v)));
  const effLean = mapCh(trace.leanRad, n, (v) => r1(toDeg(v)));
  const leanIsBike = opts.bikeLeanMethod !== null && bikeLean.some((v) => v != null);
  const leanEstimated = leanIsBike && opts.bikeLeanMethod === 'ESTIMATED';
  const sdRad = leanIsBike ? trace.sd.bikeLeanRad : trace.sd.leanRad;
  const markerAt = (key: 'entry' | 'apex' | 'exit', label: string) => ({ key, label, at: toIndex(corner[key].offsetS) });
  const peakAt = trace.peakCombinedOffsetS == null ? null : toIndex(trace.peakCombinedOffsetS);
  return {
    n,
    dtS: dt,
    t0RelS: trace.startOffsetS - corner.entry.offsetS,
    durationS: Math.max(0, (n - 1) * dt),
    speed: mapCh(trace.speedMps, n, (v) => r1(Math.max(0, convertSpeed(v, opts.units)))),
    speedUnit: speedUnit(opts.units),
    lean: leanIsBike ? bikeLean : effLean,
    effLean,
    longG: mapCh(trace.longAccelMps2, n, (v) => r3(v / G0)),
    latG: mapCh(trace.latAccelMps2, n, (v) => r3(v / G0)),
    conf,
    leanLabel: leanEstimated ? '≈ bike lean (est.)' : leanIsBike ? 'bike lean' : leanMethodLabel(opts.leanMethod),
    leanIsBike,
    leanEstimated,
    leanSdText: sdRad == null ? null : `± ${Math.max(1, Math.round(toDeg(sdRad)))}°`,
    braking: trace.braking
      .map((b) => ({ from: Math.max(0, toIndex(b.startOffsetS)), to: Math.min(n - 1, toIndex(b.endOffsetS)) }))
      .filter((b) => b.to > b.from),
    markers: [markerAt('entry', 'entry'), markerAt('apex', 'apex'), markerAt('exit', 'exit')].filter((m) => m.at >= 0 && m.at <= n - 1),
    peak: {
      at: peakAt != null && peakAt >= 0 && peakAt <= n - 1 ? peakAt : null,
      display: displayMeasured('Acceleration used, peak', trace.peakCombinedAccelMps2, formatG, { nullReason: 'not enough data in the corner' }),
    },
    lowShare: n > 0 ? low / n : 0,
    noDataShare: n > 0 ? none / n : 0,
    overall: trace.confidenceOverall,
  };
}

/** A y-domain with a little headroom; `symmetric` centres 0 (lean, g). Never degenerate. */
export function niceDomain(values: readonly (number | null)[][], opts: { minSpan: number; symmetric?: boolean; floorZero?: boolean }): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const arr of values) {
    for (const v of arr) {
      if (v == null) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo)) return opts.symmetric ? [-opts.minSpan / 2, opts.minSpan / 2] : [0, opts.minSpan];
  if (opts.symmetric) {
    const m = Math.max(Math.abs(lo), Math.abs(hi), opts.minSpan / 2) * 1.1;
    return [-m, m];
  }
  if (opts.floorZero) lo = Math.min(0, lo);
  const pad = Math.max((hi - lo) * 0.1, (opts.minSpan - (hi - lo)) / 2, 0);
  return [opts.floorZero ? Math.max(0, lo - pad) : lo - pad, hi + pad];
}

export interface SeriesPaths {
  /** High- and medium-confidence segments. */
  solid: string;
  /** Segments touching a low-confidence sample (drawn faded and dashed). */
  low: string;
}

const fx = (v: number) => (Math.round(v * 10) / 10).toString();

/**
 * SVG path strings for one channel. A segment between two samples is drawn when both have a value and data; it is
 * "low" when either end is low confidence. Gaps (null or `-`) break the line, so missing data is never interpolated.
 */
export function seriesPaths(values: readonly (number | null)[], conf: readonly SampleConfidence[], w: number, h: number, domain: [number, number]): SeriesPaths {
  const n = values.length;
  const [d0, d1] = domain;
  const span = d1 - d0 || 1;
  const x = (i: number) => (n <= 1 ? 0 : (i / (n - 1)) * w);
  const y = (v: number) => h - ((v - d0) / span) * h;
  return segmentPaths(n, (i) => {
    const v = values[i];
    return v == null || conf[i] == null ? null : [x(i), y(v)];
  }, conf);
}

/** g-g (friction-circle style) trajectory: x = lateral g (right +), y = longitudinal g (accelerating up, braking down). */
export function ggPaths(latG: readonly (number | null)[], longG: readonly (number | null)[], conf: readonly SampleConfidence[], size: number, gMax: number): SeriesPaths {
  const c = size / 2;
  const r = size / 2;
  return segmentPaths(latG.length, (i) => {
    const a = latG[i];
    const b = longG[i];
    return a == null || b == null || conf[i] == null ? null : [c + (a / gMax) * r, c - (b / gMax) * r];
  }, conf);
}

function segmentPaths(n: number, point: (i: number) => [number, number] | null, conf: readonly SampleConfidence[]): SeriesPaths {
  const solid: string[] = [];
  const low: string[] = [];
  let lastSolid = -2;
  let lastLow = -2;
  let prev = point(0);
  for (let i = 1; i < n; i++) {
    const cur = point(i);
    if (prev && cur) {
      const isLow = conf[i - 1] === 'low' || conf[i] === 'low';
      const out = isLow ? low : solid;
      const last = isLow ? lastLow : lastSolid;
      if (last !== i - 1) out.push(`M${fx(prev[0])} ${fx(prev[1])}`);
      out.push(`L${fx(cur[0])} ${fx(cur[1])}`);
      if (isLow) lastLow = i;
      else lastSolid = i;
    }
    prev = cur;
  }
  return { solid: solid.join(''), low: low.join('') };
}

/** g-g scale: the next 0.25 g above the largest combined value, at least 0.5 g, at most 1.25 g. */
export function ggScale(latG: readonly (number | null)[], longG: readonly (number | null)[]): number {
  let m = 0;
  for (let i = 0; i < latG.length; i++) {
    const a = latG[i];
    const b = longG[i];
    if (a == null || b == null) continue;
    m = Math.max(m, Math.hypot(a, b));
  }
  return Math.min(1.25, Math.max(0.5, Math.ceil((m * 1.05) / 0.25) * 0.25));
}

/** Time relative to the corner's entry: "−3.0 s", "+1.2 s", "0.0 s". */
export function formatRelTime(s: number): string {
  const r = Math.round(s * 10) / 10;
  if (r === 0) return '0.0 s';
  return `${r > 0 ? '+' : '−'}${Math.abs(r).toFixed(1)} s`;
}

export interface ReadoutCell {
  label: string;
  text: string;
}

/** The values at one sample, for the readout under the charts (recomputed only when the rider lets go of the scrub). */
export function readoutAt(m: ReplayModel, index: number): { time: string; confidence: string; cells: ReadoutCell[] } {
  const i = Math.max(0, Math.min(m.n - 1, Math.round(index)));
  const c = m.conf[i] ?? null;
  const num = (v: number | null | undefined, f: (v: number) => string) => (v == null || c === null ? NO_VALUE : f(v));
  const lean = (v: number) => `${Math.round(Math.abs(v))}°${Math.round(Math.abs(v)) === 0 ? '' : v > 0 ? ' R' : ' L'}`;
  const pre = c === 'medium' ? '≈' : '';
  const cells: ReadoutCell[] = [
    { label: 'Speed', text: num(m.speed[i], (v) => `${pre}${formatNumber(v, 0)} ${m.speedUnit}`) },
    { label: m.leanLabel, text: num(m.lean[i], (v) => `${pre}${lean(v)}`) },
  ];
  if (m.leanIsBike) cells.push({ label: 'effective lean', text: num(m.effLean[i], (v) => `${pre}${lean(v)}`) });
  cells.push(
    { label: 'Long g', text: num(m.longG[i], (v) => `${pre}${Math.abs(v).toFixed(2)} g ${v < -0.005 ? 'braking' : v > 0.005 ? 'drive' : ''}`.trim()) },
    { label: 'Lat g', text: num(m.latG[i], (v) => `${pre}${Math.abs(v).toFixed(2)} g${v > 0.005 ? ' R' : v < -0.005 ? ' L' : ''}`) },
  );
  return {
    time: `${formatRelTime(m.t0RelS + i * m.dtS)} from entry`,
    confidence: c === null ? 'no data at this moment' : confidenceShort(c),
    cells,
  };
}
