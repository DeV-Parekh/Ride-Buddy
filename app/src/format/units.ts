/**
 * Pure display formatters. All inputs are SI (CONTRACTS §1.1); conversion happens only here.
 * Numbers use Indian digit grouping (en-IN: 1,23,456) and are formatted by hand, because Hermes ships a reduced
 * `Intl` and the output must be identical in tests and on the phone.
 */
export type Units = 'metric' | 'imperial';

export const G0 = 9.80665;
const M_PER_MILE = 1609.344;
const M_PER_FOOT = 0.3048;

export interface Formatted {
  value: string;
  unit: string;
}

export const NO_VALUE = '—';

function isNum(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

/** Groups the integer part en-IN style: 1234567 → "12,34,567". */
export function groupIndian(intDigits: string): string {
  if (intDigits.length <= 3) return intDigits;
  const last3 = intDigits.slice(-3);
  let rest = intDigits.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) {
    parts.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest.length > 0) parts.unshift(rest);
  return `${parts.join(',')},${last3}`;
}

/** Fixed-decimals number with en-IN grouping. Negative zero prints as "0". */
export function formatNumber(n: number, decimals = 0): string {
  const fixed = Math.abs(n).toFixed(decimals);
  const isZero = Number(fixed) === 0;
  const [int = '0', frac] = fixed.split('.');
  const sign = n < 0 && !isZero ? '−' : '';
  return `${sign}${groupIndian(int)}${frac !== undefined ? `.${frac}` : ''}`;
}

export function speedUnit(units: Units): string {
  return units === 'metric' ? 'km/h' : 'mph';
}

export function convertSpeed(mps: number, units: Units): number {
  return units === 'metric' ? mps * 3.6 : (mps * 3600) / M_PER_MILE;
}

export function formatSpeed(mps: number | null | undefined, units: Units): Formatted {
  if (!isNum(mps)) return { value: NO_VALUE, unit: speedUnit(units) };
  return { value: formatNumber(Math.max(0, convertSpeed(mps, units)), 0), unit: speedUnit(units) };
}

/** Distance: metres below 1 km (feet below 0.1 mi), one decimal below 100 km, whole km above. */
export function formatDistance(m: number | null | undefined, units: Units): Formatted {
  if (!isNum(m)) return { value: NO_VALUE, unit: units === 'metric' ? 'km' : 'mi' };
  const d = Math.max(0, m);
  // Round first, then pick the unit and the decimals, so 999.7 m reads "1.0 km" (not "1,000 m") and 99.97 km reads
  // "100 km" (not "100.0 km").
  if (units === 'metric') {
    const r10 = Math.round(d / 10) * 10;
    if (r10 < 1000) return { value: formatNumber(r10, 0), unit: 'm' };
    const km = d / 1000;
    return { value: formatNumber(km, Math.round(km * 10) / 10 < 100 ? 1 : 0), unit: 'km' };
  }
  const mi = d / M_PER_MILE;
  if (Math.round(mi * 10) / 10 < 0.1) return { value: formatNumber(Math.round(d / M_PER_FOOT / 10) * 10, 0), unit: 'ft' };
  return { value: formatNumber(mi, Math.round(mi * 10) / 10 < 100 ? 1 : 0), unit: 'mi' };
}

/** A distance uncertainty: whole metres below 1 km (never "± 0 m"), then km with 1–2 decimals (audit L2). */
export function formatSdDistance(sd: number, units: Units): Formatted {
  if (!isNum(sd)) return { value: NO_VALUE, unit: units === 'metric' ? 'm' : 'ft' };
  const d = Math.max(0, sd);
  if (units === 'metric') {
    if (d < 1000) return { value: formatNumber(Math.max(1, Math.round(d)), 0), unit: 'm' };
    return { value: formatNumber(d / 1000, d < 10_000 ? 2 : 1), unit: 'km' };
  }
  const ft = d / M_PER_FOOT;
  if (ft < 5280) return { value: formatNumber(Math.max(1, Math.round(ft)), 0), unit: 'ft' };
  return { value: formatNumber(d / M_PER_MILE, 2), unit: 'mi' };
}

export function formatElevation(m: number | null | undefined, units: Units): Formatted {
  if (!isNum(m)) return { value: NO_VALUE, unit: units === 'metric' ? 'm' : 'ft' };
  return units === 'metric'
    ? { value: formatNumber(m, 0), unit: 'm' }
    : { value: formatNumber(m / M_PER_FOOT, 0), unit: 'ft' };
}

export function formatRadius(m: number | null | undefined, units: Units): Formatted {
  if (!isNum(m)) return { value: NO_VALUE, unit: units === 'metric' ? 'm' : 'ft' };
  return units === 'metric'
    ? { value: formatNumber(m, 0), unit: 'm' }
    : { value: formatNumber(m / M_PER_FOOT, 0), unit: 'ft' };
}

/** Acceleration in g with two decimals, as a magnitude (callers add direction words). */
export function formatG(mps2: number | null | undefined): Formatted {
  if (!isNum(mps2)) return { value: NO_VALUE, unit: 'g' };
  return { value: (Math.abs(mps2) / G0).toFixed(2), unit: 'g' };
}

export function toDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

export type LeanSide = 'L' | 'R' | null;

/** Signed lean (+ right, CONTRACTS §1.4) → whole degrees plus side. Below 0.5° the side is null (upright). */
export function formatLean(rad: number | null | undefined): { value: string; side: LeanSide; deg: number | null } {
  if (!isNum(rad)) return { value: NO_VALUE, side: null, deg: null };
  const deg = Math.round(Math.abs(toDeg(rad)));
  const side: LeanSide = deg === 0 ? null : rad > 0 ? 'R' : 'L';
  return { value: `${deg}°`, side, deg };
}

/** A lean magnitude (≥ 0) for a known side, e.g. max lean left. */
export function formatLeanMagnitude(rad: number | null | undefined): string {
  if (!isNum(rad)) return NO_VALUE;
  return `${Math.round(Math.abs(toDeg(rad)))}°`;
}

export function formatPercent(ratio: number | null | undefined, decimals = 0): string {
  if (!isNum(ratio)) return NO_VALUE;
  return `${formatNumber(ratio * 100, decimals)} %`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!isNum(bytes)) return NO_VALUE;
  const b = Math.max(0, bytes);
  // 1000-based, like Android Settings → Storage, so "free on phone" matches what the phone says.
  if (b < 1e3) return `${b} B`;
  if (b < 1e6) return `${(b / 1e3).toFixed(0)} KB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(1)} MB`;
  return `${(b / 1e9).toFixed(2)} GB`;
}
