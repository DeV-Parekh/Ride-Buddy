import type { Confidence, LatLon, MeasuredValue } from '@/engine/types';

/**
 * A1: fuel log, real-world mileage (tank to tank) and odometer calibration (docs/research/features.md §3.1, §3.3, §5 A1).
 * Pure functions; every number carries its ± and a confidence, and nothing is returned from too little data.
 *
 * Constants and where they come from:
 * - FILL_LEVEL_SD_L: a pump cut-off "full" repeats to about ±0.2–0.3 L (side stand vs upright, cut-off) [estimate,
 *   features §3.1]. Only the first and last fill of a span matter (the middle fills telescope), hence √2·0.25 L.
 * - GNSS_REL_SD_FLOOR: GNSS ride distance is treated as ±1 % even when core reports a smaller sd (core's sd is the
 *   noise part; 1 Hz chord cutting and unmodelled bias are not in it). Contract "high" distance = ±1 % (features §3.2).
 * - UNCALIBRATED_ODO_REL_SD: a bike odometer that has not been checked against GNSS is taken as ±3 % [estimate];
 *   speedometers are allowed to over-read by up to 10 % + 4 km/h (UN R39), odometers usually by less.
 */
export const FILL_LEVEL_SD_L = 0.25;
export const GNSS_REL_SD_FLOOR = 0.01;
export const UNCALIBRATED_ODO_REL_SD = 0.03;
/** Largest straight-line gap between one ride's end and the next ride's start that still counts as "covered". */
export const FUEL_MAX_GAP_M = 1000;
/** Calibration needs the bike parked where the last ride ended (GNSS noise only). */
export const CALIBRATION_MAX_GAP_M = 200;
/** A span or pooled figure with a relative sd above this is not shown at all. */
export const MAX_SHOWN_REL_SD = 0.15;
/** Calibration gates (features §3.3): ≥ 50 km of ride spans, ≥ 2 spans, each ≥ 5 km, all agreeing. */
export const CALIBRATION_MIN_TOTAL_KM = 50;
export const CALIBRATION_MIN_SPANS = 2;
export const CALIBRATION_MIN_SPAN_KM = 5;

export interface FuelFill {
  id: string;
  filledAt: string;
  litres: number;
  /** Total paid for this fill (₹), or null when not entered. */
  priceTotal: number | null;
  isFull: boolean;
  odometerKm: number | null;
  /** 0.1 when the rider typed a decimal, 1 when a whole number (sets the reading's sd). */
  odometerResolutionKm: number | null;
}

export interface RideForDistance {
  id: string;
  startedAt: string;
  endedAt: string;
  distanceM: MeasuredValue;
  start: LatLon | null;
  end: LatLon | null;
}

/** Odometer/trip-meter reading uncertainty: reading + rounding [estimate]; features §3.3 uses 0.1 km per reading. */
export function readingSdKm(resolutionKm: number | null | undefined): number {
  return resolutionKm != null && resolutionKm < 1 ? 0.1 : 0.3;
}

export function haversineM(a: LatLon, b: LatLon): number {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const ms = (iso: string) => new Date(iso).getTime();

/** GNSS distance sd used for fuel/calibration: max(core sd, 1 % of the distance). */
export function gnssSdM(d: MeasuredValue): number {
  const v = d.value ?? 0;
  return Math.max(d.sd ?? 0, GNSS_REL_SD_FLOOR * v);
}

export interface Coverage {
  covered: boolean;
  /** Why the window is not covered (rider-readable). */
  reason: string | null;
  distanceM: number;
  sdM: number;
  rideCount: number;
}

/**
 * GNSS distance over a time window, if the recorded rides cover it end to end: every ride has a distance of at least
 * medium confidence and each ride starts within `maxGapM` of where the previous ended. The straight-line gaps are
 * added as unrecorded movement with sd = half the gap [estimate].
 */
export function gnssCoverage(rides: readonly RideForDistance[], maxGapM: number): Coverage {
  const sorted = [...rides].sort((a, b) => ms(a.startedAt) - ms(b.startedAt));
  const none = (reason: string): Coverage => ({ covered: false, reason, distanceM: 0, sdM: 0, rideCount: sorted.length });
  if (sorted.length === 0) return none('no recorded rides in this span');
  let distanceM = 0;
  let sdM = 0;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    if (!r) continue;
    if (r.distanceM.value == null || (r.distanceM.confidence !== 'high' && r.distanceM.confidence !== 'medium')) {
      return none('a ride in this span has no reliable GPS distance');
    }
    distanceM += r.distanceM.value;
    sdM += gnssSdM(r.distanceM);
    const prev = sorted[i - 1];
    if (prev) {
      if (!prev.end || !r.start) return none('a ride in this span has no GPS start or end point');
      const gap = haversineM(prev.end, r.start);
      if (gap > maxGapM) return none('some riding between these fills was not recorded');
      distanceM += gap;
      sdM += gap / 2;
    }
  }
  return { covered: true, reason: null, distanceM, sdM, rideCount: sorted.length };
}

export type DistanceSource = 'ODOMETER_CALIBRATED' | 'ODOMETER' | 'GNSS';

export const DISTANCE_SOURCE_LABEL: Record<DistanceSource, string> = {
  ODOMETER_CALIBRATED: 'odometer, calibrated against GPS',
  ODOMETER: 'odometer (not calibrated yet)',
  GNSS: 'recorded rides (GPS)',
};

export interface SpanDistance {
  m: number;
  sdM: number;
  source: DistanceSource;
}

export interface Calibration {
  /** factor c = GNSS distance / odometer distance. */
  factor: number;
  factorSd: number;
  /** Odometer error, (odometer / GNSS − 1): +0.031 = reads 3.1 % high. */
  odometerError: MeasuredValue;
  spanCount: number;
  totalGnssKm: number;
}

function confidenceFor(rel: number, cap: Confidence): Confidence | null {
  if (!Number.isFinite(rel) || rel > MAX_SHOWN_REL_SD) return null;
  const c: Confidence = rel <= 0.02 ? 'high' : rel <= 0.05 ? 'medium' : 'low';
  return cap === 'medium' && c === 'high' ? 'medium' : cap === 'low' ? 'low' : c;
}

/** Best distance estimate between two fills: the source with the smallest relative sd. */
export function spanDistance(
  a: FuelFill,
  b: FuelFill,
  ridesInSpan: readonly RideForDistance[],
  calibration: Calibration | null,
): { best: SpanDistance | null; reason: string | null } {
  const candidates: SpanDistance[] = [];
  let reason: string | null = null;
  if (a.odometerKm != null && b.odometerKm != null) {
    const dKm = b.odometerKm - a.odometerKm;
    if (dKm > 0) {
      const readSd = Math.hypot(readingSdKm(a.odometerResolutionKm), readingSdKm(b.odometerResolutionKm));
      if (calibration) {
        const m = dKm * calibration.factor * 1000;
        const rel = Math.hypot(calibration.factorSd / calibration.factor, readSd / dKm);
        candidates.push({ m, sdM: rel * m, source: 'ODOMETER_CALIBRATED' });
      } else {
        const m = dKm * 1000;
        const rel = Math.hypot(UNCALIBRATED_ODO_REL_SD, readSd / dKm);
        candidates.push({ m, sdM: rel * m, source: 'ODOMETER' });
      }
    } else {
      reason = 'the odometer readings of these fills do not increase';
    }
  }
  const cov = gnssCoverage(ridesInSpan, FUEL_MAX_GAP_M);
  if (cov.covered && cov.distanceM > 0) candidates.push({ m: cov.distanceM, sdM: cov.sdM, source: 'GNSS' });
  else if (candidates.length === 0 && reason === null) reason = `no distance: enter odometer readings at both fills, or record every ride (${cov.reason ?? ''})`;
  candidates.sort((x, y) => x.sdM / x.m - y.sdM / y.m);
  return { best: candidates[0] ?? null, reason: candidates[0] ? null : reason };
}

export interface MileageSpan {
  startFillId: string;
  endFillId: string;
  startAt: string;
  endAt: string;
  /** Litres added after the opening full fill, up to and including the closing full fill. */
  litres: number;
  distance: SpanDistance | null;
  /** km per litre; null with `reason` when it cannot be stated honestly. */
  kmPerL: MeasuredValue;
  /** ₹ per km; null when any fill in the span has no price. */
  costPerKm: MeasuredValue;
  reason: string | null;
}

export interface OpenSpan {
  sinceFillId: string;
  sinceAt: string;
  litresSince: number;
  partialFills: number;
}

export interface FuelReport {
  spans: MileageSpan[];
  /** Last ≤ 3 spans with a distance, pooled. */
  recent: MeasuredValue & { spanCount: number; costPerKm: MeasuredValue };
  lifetime: MeasuredValue & { spanCount: number; costPerKm: MeasuredValue };
  open: OpenSpan | null;
  /** Fills before the first full tank cannot be used (unknown starting level). */
  unusedLeadingFills: number;
}

const NONE: MeasuredValue = { value: null, confidence: null, sd: null };

function measured(value: number, rel: number, cap: Confidence): MeasuredValue {
  const confidence = confidenceFor(rel, cap);
  return confidence ? { value, confidence, sd: rel * value } : NONE;
}

/**
 * Tank-to-tank spans (features §3.1): a span runs from one full fill to the next full fill; partial fills in between
 * add litres but never close a span. A single span is at most medium confidence; pooled figures can be high only
 * from ≥ 3 spans (features §3.1 "high when ≥ 3 full-to-full tanks").
 */
export function fuelReport(fillsIn: readonly FuelFill[], rides: readonly RideForDistance[], calibration: Calibration | null): FuelReport {
  const fills = [...fillsIn].sort((a, b) => ms(a.filledAt) - ms(b.filledAt));
  const spans: MileageSpan[] = [];
  const firstFull = fills.findIndex((f) => f.isFull);
  let open: OpenSpan | null = null;
  if (firstFull >= 0) {
    let startIdx = firstFull;
    let litres = 0;
    let price = 0;
    let priceKnown = true;
    let partials = 0;
    for (let i = firstFull + 1; i < fills.length; i++) {
      const f = fills[i];
      const s = fills[startIdx];
      if (!f || !s) continue;
      litres += f.litres;
      if (f.priceTotal == null) priceKnown = false;
      else price += f.priceTotal;
      if (!f.isFull) {
        partials++;
        continue;
      }
      const inSpan = rides.filter((r) => ms(r.startedAt) >= ms(s.filledAt) && ms(r.startedAt) < ms(f.filledAt));
      const straddles = inSpan.some((r) => ms(r.endedAt) > ms(f.filledAt));
      const { best, reason } = spanDistance(s, f, straddles ? [] : inSpan, calibration);
      let kmPerL = NONE;
      let costPerKm = NONE;
      let why = reason;
      if (best) {
        const rel = Math.hypot((Math.SQRT2 * FILL_LEVEL_SD_L) / litres, best.sdM / best.m);
        kmPerL = measured(best.m / 1000 / litres, rel, 'medium');
        if (kmPerL.value == null) why = `too little fuel in this span for a reliable figure (± over ${Math.round(MAX_SHOWN_REL_SD * 100)} %)`;
        else if (priceKnown) costPerKm = measured(price / (best.m / 1000), rel, 'medium');
      }
      spans.push({ startFillId: s.id, endFillId: f.id, startAt: s.filledAt, endAt: f.filledAt, litres, distance: best, kmPerL, costPerKm, reason: why });
      startIdx = i;
      litres = 0;
      price = 0;
      priceKnown = true;
      partials = 0;
    }
    const last = fills[startIdx];
    if (last && startIdx < fills.length - 1) open = { sinceFillId: last.id, sinceAt: last.filledAt, litresSince: litres, partialFills: partials };
    else if (last) open = { sinceFillId: last.id, sinceAt: last.filledAt, litresSince: 0, partialFills: 0 };
  }
  const usable = spans.filter((s) => s.distance !== null);
  return {
    spans,
    recent: pool(usable.slice(-3)),
    lifetime: pool(usable),
    open,
    unusedLeadingFills: firstFull < 0 ? fills.length : firstFull,
  };
}

/**
 * Pools spans: Σ distance / Σ litres. Consecutive spans telescope, so each unbroken chain contributes the fill-level
 * error once (√2·0.25 L); distance sds add linearly (correlated, as in CONTRACTS v1.4).
 */
export function pool(spans: readonly MileageSpan[]): MeasuredValue & { spanCount: number; costPerKm: MeasuredValue } {
  const withD = spans.filter((s): s is MileageSpan & { distance: SpanDistance } => s.distance !== null);
  if (withD.length === 0) return { ...NONE, spanCount: 0, costPerKm: NONE };
  let litres = 0;
  let dM = 0;
  let sdM = 0;
  let chains = 0;
  let allGnssOrCal = true;
  let price = 0;
  let priceKnown = true;
  let prevEnd: string | null = null;
  for (const s of withD) {
    litres += s.litres;
    dM += s.distance.m;
    sdM += s.distance.sdM;
    if (s.distance.source === 'ODOMETER') allGnssOrCal = false;
    if (s.costPerKm.value == null) priceKnown = false;
    else price += s.costPerKm.value * (s.distance.m / 1000);
    if (prevEnd !== s.startFillId) chains++;
    prevEnd = s.endFillId;
  }
  const rel = Math.hypot((Math.sqrt(2 * chains) * FILL_LEVEL_SD_L) / litres, sdM / dM);
  const cap: Confidence = allGnssOrCal && withD.length >= 3 ? 'high' : 'medium';
  const kmPerL = measured(dM / 1000 / litres, rel, cap);
  const costPerKm = priceKnown && kmPerL.value != null ? measured(price / (dM / 1000), rel, cap) : NONE;
  return { ...kmPerL, spanCount: withD.length, costPerKm };
}

/** Money spent on fuel in a local calendar month (exact: rider-entered prices). */
export function monthSpend(fills: readonly FuelFill[], year: number, month0: number): { total: number; fills: number; fillsWithoutPrice: number } {
  let total = 0;
  let n = 0;
  let missing = 0;
  for (const f of fills) {
    const d = new Date(f.filledAt);
    if (d.getFullYear() !== year || d.getMonth() !== month0) continue;
    n++;
    if (f.priceTotal == null) missing++;
    else total += f.priceTotal;
  }
  return { total, fills: n, fillsWithoutPrice: missing };
}

// ------------------------------------------------------------------------------------------- odometer calibration

export interface RideMeterPair {
  rideId: string;
  startKm: number;
  endKm: number;
  resolutionKm: number;
  ride: RideForDistance;
}

export type CalibrationResult =
  | { ok: true; calibration: Calibration; spans: { rideId: string; factor: number; factorSd: number; gnssKm: number }[] }
  | { ok: false; reason: string; spanCount: number; totalGnssKm: number; minimumKm: number };

/**
 * Odometer calibration (features §3.3): per ride with a trip-meter/odometer reading at start and end, c = GNSS
 * distance / meter distance. Shown only from ≥ 2 rides of ≥ 5 km each, ≥ 50 km in total, and only when every ride
 * agrees with the pooled value within 2.5 σ (otherwise a reading is probably wrong and no number is shown).
 */
export function calibrateOdometer(pairs: readonly RideMeterPair[]): CalibrationResult {
  const spans: { rideId: string; gnssM: number; gnssSdM: number; meterKm: number; readSdKm: number }[] = [];
  for (const p of pairs) {
    const d = p.ride.distanceM;
    const meterKm = p.endKm - p.startKm;
    if (d.value == null || (d.confidence !== 'high' && d.confidence !== 'medium')) continue;
    if (!(meterKm >= CALIBRATION_MIN_SPAN_KM) || d.value < CALIBRATION_MIN_SPAN_KM * 1000) continue;
    spans.push({ rideId: p.rideId, gnssM: d.value, gnssSdM: gnssSdM(d), meterKm, readSdKm: Math.SQRT2 * readingSdKm(p.resolutionKm) });
  }
  const totalGnssKm = spans.reduce((s, x) => s + x.gnssM / 1000, 0);
  const fail = (reason: string): CalibrationResult => ({ ok: false, reason, spanCount: spans.length, totalGnssKm, minimumKm: CALIBRATION_MIN_TOTAL_KM });
  if (spans.length < CALIBRATION_MIN_SPANS || totalGnssKm < CALIBRATION_MIN_TOTAL_KM) {
    return fail(`needs at least ${CALIBRATION_MIN_SPANS} rides of ${CALIBRATION_MIN_SPAN_KM}+ km with trip meter start and end, ${CALIBRATION_MIN_TOTAL_KM} km in total`);
  }
  const per = spans.map((s) => {
    const factor = s.gnssM / 1000 / s.meterKm;
    const rel = Math.hypot(s.gnssSdM / s.gnssM, s.readSdKm / s.meterKm);
    return { rideId: s.rideId, factor, factorSd: rel * factor, gnssKm: s.gnssM / 1000 };
  });
  const gnssKm = spans.reduce((a, s) => a + s.gnssM / 1000, 0);
  const meterKm = spans.reduce((a, s) => a + s.meterKm, 0);
  const gnssSdKm = spans.reduce((a, s) => a + s.gnssSdM / 1000, 0);
  const readSdKm = Math.sqrt(spans.reduce((a, s) => a + s.readSdKm ** 2, 0));
  const factor = gnssKm / meterKm;
  const rel = Math.hypot(gnssSdKm / gnssKm, readSdKm / meterKm);
  const factorSd = rel * factor;
  if (per.some((p) => Math.abs(p.factor - factor) > 2.5 * Math.hypot(p.factorSd, factorSd))) {
    return fail('the rides disagree with each other; check the trip meter readings you entered');
  }
  const err = 1 / factor - 1;
  const errSd = rel / factor;
  const confidence: Confidence = rel <= 0.015 ? 'high' : rel <= 0.03 ? 'medium' : 'low';
  return {
    ok: true,
    calibration: { factor, factorSd, odometerError: { value: err, confidence, sd: errSd }, spanCount: spans.length, totalGnssKm: gnssKm },
    spans: per,
  };
}
