import type { BrakingDrillRep, BrakingDrillResult, DrillExclusion, DrillPhonePosition, DrillSpread, DrillTimingHidden } from '@ride-engine';

import type { LeanClass, LiveMetrics } from '@/engine/types';
import { G0, NO_VALUE, type Formatted, type Units } from '@/format/units';

/**
 * Braking practice drills (feature A5, docs/research/app.md §17): the live guidance state machine, the rider-facing
 * reading of core's `BrakingDrillResult`, comparisons with the rider's own earlier sessions only, one coaching cue and
 * the context card. Pure and unit-tested; no speed glorification, no reaction time, no ranking.
 */

export const DRILL_CAP_KMH = 40;
export const DRILL_CAP_MPS = DRILL_CAP_KMH / 3.6;
export const DRILL_TARGETS_KMH = [20, 30, 40] as const;
export type DrillTargetKmh = (typeof DRILL_TARGETS_KMH)[number];
/** The live check aborts slightly above the cap (≈ 1 km/h, the live speed's own noise) after 0.4 s. */
export const LIVE_ABORT_MPS = DRILL_CAP_MPS + 0.3;
export const LIVE_ABORT_TICKS = 2;
/** Ride normally this long first, so core learns the phone's forward axis (audit H7: GNSS-sourced stops are low). */
export const WARMUP_MOVING_S = 60;

export type DrillPhase = 'warmup' | 'ready' | 'runUp' | 'atSpeed' | 'braking' | 'aborted';

export interface DrillLiveState {
  phase: DrillPhase;
  /** Stops detected live (provisional; the measured reps come from core after the session). */
  stops: number;
  overCapTicks: number;
  /** The rider was below 1 m/s (stopped) since the last stop was counted. */
  wasMoving: boolean;
  reachedTarget: boolean;
}

export const INITIAL_DRILL_STATE: DrillLiveState = { phase: 'warmup', stops: 0, overCapTicks: 0, wasMoving: false, reachedTarget: false };

/** One live tick (≈ 5 Hz). */
export function drillTick(s: DrillLiveState, m: LiveMetrics, targetMps: number): DrillLiveState {
  if (s.phase === 'aborted') return s;
  const v = m.speedMps.value ?? 0;
  const overCapTicks = v > LIVE_ABORT_MPS ? s.overCapTicks + 1 : 0;
  if (overCapTicks >= LIVE_ABORT_TICKS) return { ...s, phase: 'aborted', overCapTicks };
  const moving = v >= 2.0;
  const stopped = v < 1.0;
  if (s.phase === 'warmup') {
    return { ...s, overCapTicks, phase: m.movingTimeS >= WARMUP_MOVING_S && stopped ? 'ready' : 'warmup' };
  }
  let { stops, wasMoving, reachedTarget } = s;
  if (moving) wasMoving = true;
  if (v >= targetMps - 2 / 3.6) reachedTarget = true;
  const decel = -(m.longAccelMps2.value ?? 0);
  let phase: DrillPhase;
  if (stopped) {
    if (wasMoving) {
      // A stop counts when the run-up was real (moving) and the rider reached the target speed.
      if (reachedTarget) stops += 1;
      wasMoving = false;
      reachedTarget = false;
    }
    phase = 'ready';
  } else if (m.braking.active || (reachedTarget && decel >= 1.0)) {
    phase = 'braking';
  } else if (reachedTarget) {
    phase = 'atSpeed';
  } else {
    phase = 'runUp';
  }
  return { phase, stops, overCapTicks, wasMoving, reachedTarget };
}

export const PHASE_TEXT: Record<DrillPhase, { title: string; body: string }> = {
  warmup: { title: 'Warm up', body: 'Ride normally for about a minute, then stop. The phone learns which way is forward.' },
  ready: { title: 'Ready', body: 'Look ahead, check the area is clear, then ride up to your target speed in a straight line.' },
  runUp: { title: 'Run-up', body: 'Build up to your target speed, straight and steady.' },
  atSpeed: { title: 'At speed', body: 'Squeeze both brakes progressively and come to a straight stop. Eyes up.' },
  braking: { title: 'Braking', body: 'Keep the bike straight, squeeze, stop.' },
  aborted: { title: 'Drill stopped: above 40 km/h', body: 'The drill ended because the bike went above 40 km/h. Nothing from this session is kept.' },
};

// ------------------------------------------------------------------------------------------------- reading results

export const toG = (mps2: number): number => mps2 / G0;

/** A stopping distance: metres with one decimal (feet whole); the ride formatter rounds to 10 m, too coarse here. */
export function formatStopDistance(m: number | null | undefined, units: Units): Formatted {
  if (m == null || !Number.isFinite(m)) return { value: NO_VALUE, unit: units === 'metric' ? 'm' : 'ft' };
  return units === 'metric' ? { value: Math.max(0, m).toFixed(1), unit: 'm' } : { value: Math.round(Math.max(0, m) / 0.3048).toString(), unit: 'ft' };
}

export const EXCLUSION_TEXT: Record<DrillExclusion, string> = {
  EXCEEDED_SPEED_CAP: 'the run-up went above the 40 km/h cap',
  TOO_SLOW: 'braking started below 13 km/h, too slow to measure',
  NOT_STRAIGHT: 'the bike turned while braking (not a straight-line stop)',
  DATA_GAP: 'GPS or motion data was missing during the stop',
  NO_FIRM_BRAKING: 'the bike rolled to a stop without firm braking',
};

export const TIMING_HIDDEN_TEXT: Record<DrillTimingHidden, string> = {
  PHONE_POSITION: 'Brake build-up timing is not shown for a jacket pocket or bag: the phone moves too much on its own to time it.',
  FORWARD_AXIS_NOT_LEARNT: 'Timing not shown: the phone had not yet learnt which way is forward (ride a minute first).',
  PLACEMENT_UNCERTAIN: 'Timing not shown: the phone could not tell where it was during this stop.',
};

export const POSITION_LABEL: Record<DrillPhonePosition, string> = {
  TROUSER_POCKET: 'Trouser pocket',
  JACKET_POCKET: 'Jacket pocket',
  BAG: 'Backpack or tank bag',
  MOUNTED: 'Mounted on the bike',
};

/** Reps whose deceleration is usable for comparisons (not low confidence). */
export function usableReps(r: BrakingDrillResult): BrakingDrillRep[] {
  return r.reps.filter((x) => x.peakDecelMps2.value != null && x.peakDecelMps2.confidence !== 'low');
}

export interface SessionStats {
  reps: number;
  peakMeanMps2: number | null;
  meanDecelMps2: number | null;
  /** Standard error of the session's mean deceleration (for comparisons). */
  meanDecelSe: number | null;
  buildUpMedianS: number | null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const hi = s[m] ?? 0;
  return s.length % 2 ? hi : ((s[m - 1] ?? hi) + hi) / 2;
}

export function sessionStats(r: BrakingDrillResult): SessionStats {
  const reps = usableReps(r);
  const peaks = reps.flatMap((x) => (x.peakDecelMps2.value != null ? [x.peakDecelMps2.value] : []));
  const means = reps.flatMap((x) => (x.meanDecelMps2.value != null ? [{ v: x.meanDecelMps2.value, sd: x.meanDecelMps2.sd ?? 0.3 }] : []));
  const builds = reps.flatMap((x) => (x.buildUpS.value != null && !x.buildUpBelowResolution ? [x.buildUpS.value] : []));
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const meanDecel = avg(means.map((m) => m.v));
  let se: number | null = null;
  if (means.length >= 2 && meanDecel != null) {
    const sd = Math.sqrt(means.reduce((a, m) => a + (m.v - meanDecel) ** 2, 0) / (means.length - 1));
    const meas = Math.sqrt(means.reduce((a, m) => a + m.sd ** 2, 0) / means.length);
    se = Math.max(sd, meas) / Math.sqrt(means.length);
  } else if (means[0]) {
    se = means[0].sd;
  }
  return { reps: reps.length, peakMeanMps2: avg(peaks), meanDecelMps2: meanDecel, meanDecelSe: se, buildUpMedianS: median(builds) };
}

export interface StoredDrillSession {
  id: string;
  rideId: string;
  createdAt: string;
  bikeId: string | null;
  targetKmh: number;
  phonePosition: DrillPhonePosition;
  result: BrakingDrillResult;
}

export type Comparison =
  | { kind: 'none' }
  | { kind: 'clear'; direction: 'firmer' | 'gentler'; deltaMps2: number; previousMps2: number; previousCount: number }
  | { kind: 'no_clear_change'; deltaMps2: number; previousMps2: number; previousCount: number };

/**
 * This session vs the rider's own earlier sessions from a similar speed (±5 km/h), the newest five. A change is called
 * only when it exceeds twice the combined standard error; otherwise "no clear change". Never against other riders.
 */
export function compareWithOwnSessions(current: StoredDrillSession, previous: readonly StoredDrillSession[]): Comparison {
  const cur = sessionStats(current.result);
  if (cur.meanDecelMps2 == null || cur.meanDecelSe == null) return { kind: 'none' };
  const earlier = previous
    .filter((p) => p.id !== current.id && p.createdAt < current.createdAt && Math.abs(p.targetKmh - current.targetKmh) <= 5)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 5)
    .map((p) => sessionStats(p.result))
    .filter((s): s is SessionStats & { meanDecelMps2: number; meanDecelSe: number } => s.meanDecelMps2 != null && s.meanDecelSe != null);
  if (earlier.length === 0) return { kind: 'none' };
  const prev = earlier.reduce((a, s) => a + s.meanDecelMps2, 0) / earlier.length;
  const prevSe = Math.sqrt(earlier.reduce((a, s) => a + s.meanDecelSe ** 2, 0)) / earlier.length;
  const delta = cur.meanDecelMps2 - prev;
  const limit = 2 * Math.sqrt(cur.meanDecelSe ** 2 + prevSe ** 2);
  if (Math.abs(delta) > limit) {
    return { kind: 'clear', direction: delta > 0 ? 'firmer' : 'gentler', deltaMps2: delta, previousMps2: prev, previousCount: earlier.length };
  }
  return { kind: 'no_clear_change', deltaMps2: delta, previousMps2: prev, previousCount: earlier.length };
}

/** One supportive cue (research A5: "practise smoothness, then firmness"). */
export function coachingCue(r: BrakingDrillResult): string {
  const stats = sessionStats(r);
  if (stats.reps === 0) {
    return 'No stop could be measured this time. Ride a minute first, then do straight stops from your target speed with a full stop each time.';
  }
  const timed = usableReps(r).filter((x) => x.buildUpS.value != null);
  const grabbed = timed.filter((x) => x.buildUpBelowResolution || (x.buildUpS.value ?? 1) < 0.25).length;
  if (timed.length >= 2 && grabbed * 2 >= timed.length) {
    return 'The brakes came on very quickly in most stops. Practise a progressive squeeze: take about half a second to reach full braking, so the tyres load up before you brake hard.';
  }
  const peak = r.consistency?.peakDecelMps2;
  if (peak && !peak.withinMeasurementNoise && peak.cvPct > 15) {
    return 'Your stops varied quite a bit. Aim for the same squeeze every time before you try to brake harder.';
  }
  if (peak && (peak.withinMeasurementNoise || peak.cvPct <= 10)) {
    return 'Your stops were consistent. When this feels easy and controlled, squeeze a little firmer next session — one step at a time.';
  }
  return 'Good practice. Keep the stops straight, eyes up, and build firmness gradually over sessions.';
}

export function spreadText(s: DrillSpread | null | undefined, format: (v: number) => string): string | null {
  if (!s) return null;
  if (s.withinMeasurementNoise) return `Very consistent: your stops differed by no more than the phone can tell apart (${format(s.min)}–${format(s.max)}).`;
  return `From ${format(s.min)} to ${format(s.max)} (spread ± ${format(s.spreadSd)}, ${Math.round(s.cvPct)} %).`;
}

/**
 * Context with sources (docs/research/app.md §17). Figures are what riders reached in studies, never a target: the
 * phone cannot measure grip, and the surface, tyres and brakes decide the limit.
 */
export function brakingContext(leanClass: LeanClass | null): { lines: string[]; bikeLine: string; sources: string[] } {
  const small = leanClass === 'COMMUTER' || leanClass === 'SCOOTER';
  return {
    lines: [
      'Everyday stops in traffic are usually gentle: about 0.15–0.25 g. In the MSF 100 naturalistic study the average braking level was about 0.18 g; your own first recorded ride had a firm stop of 0.25 g.',
      'In a planned hard-braking test, experienced riders on ABS motorcycles reached 0.64–0.79 g (6.2–7.7 m/s²).',
      'Studies of emergency stops without ABS report averages around 0.6–0.7 g, with novices often lower.',
    ],
    bikeLine: small
      ? 'Small commuters and scooters often have a drum or combined (CBS) brake and narrow tyres, so expect lower values than the ABS figures above. That is normal: compare with your own earlier stops.'
      : 'Your bike’s brakes (ABS or not), tyres, load and the surface set the limit. Compare with your own earlier stops, not with these figures.',
    sources: [
      'MSF 100 Motorcyclists Naturalistic Study (VTTI)',
      'Huertas-Leyva et al., Accident Analysis & Prevention 2023 (ABS emergency braking)',
      'Vavryn & Winkelbauer 2004, via IIHS review 2011',
      'Ride Buddy field test 1 (docs/research/field-test-1.md)',
    ],
  };
}

export const SAFETY_POINTS: readonly string[] = [
  'Only in an empty, closed area: an empty car park or ground with good grip. Never on a public road or in traffic.',
  'Full gear: helmet, gloves, jacket, boots. A dry, clean, level surface; no sand, gravel, oil or paint lines.',
  'Leave plenty of room ahead and around you. Check behind before every run.',
  'Keep the bike upright and straight. Squeeze, don’t grab. Look ahead, not down.',
  'Start gentle and from 20 km/h. Go firmer only when it feels easy. Above 40 km/h the drill ends and nothing is kept (with the phone in a pocket you see this when you finish).',
  'Stop the session if you feel tired, the brakes fade, or anything feels wrong.',
];
