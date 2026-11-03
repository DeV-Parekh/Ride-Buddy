import type { LatLon, MeasuredValue, RideSummary } from '@/engine/types';
import { formatLeanMagnitude } from '@/format/units';
import { localParts } from '@/format/time';

import { rideLeanView } from './dataQuality';
import { haversineM } from './fuel';

/**
 * A9: ride journal tags, photo timing and the privacy-trimmed share card (docs/research/features.md §3.11, §5 A9;
 * ARCHITECTURE §6 privacy zones; PHASE2_PLAN §3.4 rule 1: no shareable speed graphics).
 */

export const RIDE_TAGS = [
  { key: 'rain', label: 'Rode in rain' },
  { key: 'pillion', label: 'Pillion' },
  { key: 'luggage', label: 'Luggage' },
  { key: 'jacket_pocket', label: 'Phone in jacket pocket' },
  { key: 'commute', label: 'Commute' },
  { key: 'tour', label: 'Tour' },
] as const;
export type RideTag = (typeof RIDE_TAGS)[number]['key'];
export const RIDE_TAG_KEYS: readonly string[] = RIDE_TAGS.map((t) => t.key);

export function cleanTags(tags: readonly string[]): RideTag[] {
  const set = new Set(tags);
  return RIDE_TAGS.map((t) => t.key).filter((k) => set.has(k));
}

/** Route ends hidden on a share card: the first and last 500 m around start and end (features §5 A9). */
export const SHARE_TRIM_M = 500;

/**
 * Removes every part of the route within `radiusM` (straight line) of the start or the end point, so neither home
 * nor the destination can be read from the card. Points on the circle are interpolated, so the cut is clean; a
 * route that passes near home mid-ride is split into several parts. Straight-line trimming is stricter than
 * trimming 500 m of path, because the path to any point is at least its straight-line distance.
 */
export function trimRouteEnds(points: readonly LatLon[], radiusM = SHARE_TRIM_M): LatLon[][] {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last || points.length < 2) return [];
  const outside = (p: LatLon) => haversineM(p, first) >= radiusM && haversineM(p, last) >= radiusM;
  const parts: LatLon[][] = [];
  let cur: LatLon[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    const prev = i > 0 ? points[i - 1] : undefined;
    const inP = outside(p);
    const inPrev = prev ? outside(prev) : false;
    if (prev && inP !== inPrev) {
      const cut = boundaryPoint(prev, p, outside);
      if (inP) cur.push(cut);
      else {
        cur.push(cut);
        if (cur.length >= 2) parts.push(cur);
        cur = [];
      }
    }
    if (inP) cur.push(p);
  }
  if (cur.length >= 2) parts.push(cur);
  return parts;
}

/** Bisection on the segment a→b for the point where `outside` flips; returns a point that is outside. */
function boundaryPoint(a: LatLon, b: LatLon, outside: (p: LatLon) => boolean): LatLon {
  const aOut = outside(a);
  let lo = 0;
  let hi = 1;
  const at = (t: number): LatLon => ({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t });
  for (let k = 0; k < 30; k++) {
    const mid = (lo + hi) / 2;
    if (outside(at(mid)) === aOut) lo = mid;
    else hi = mid;
  }
  return aOut ? at(lo) : at(hi);
}

export function partsLengthM(parts: readonly LatLon[][]): number {
  let m = 0;
  for (const part of parts) for (let i = 1; i < part.length; i++) {
    const a = part[i - 1];
    const b = part[i];
    if (a && b) m += haversineM(a, b);
  }
  return m;
}

export interface ShareStat {
  label: string;
  value: string;
  unit: string;
  /** "≈ est." / "± 3°" etc.; always shown on the card next to the value. */
  note: string | null;
}

export interface ShareCardModel {
  title: string;
  dateText: string;
  stats: ShareStat[];
  styleTitle: string | null;
  /** Trimmed route, or null with a reason (no GPS / too short to share privately / rider turned it off). */
  route: LatLon[][] | null;
  routeNote: string;
}

/** A value on the card: high plain; medium "≈"; low or unknown left off (features §5 A9). */
function cardValue(m: MeasuredValue, fmt: (v: number) => { value: string; unit: string }): { value: string; unit: string; note: string | null } | null {
  if (m.value == null || m.confidence == null || m.confidence === 'low') return null;
  const f = fmt(m.value);
  return { value: `${m.confidence === 'medium' ? '≈' : ''}${f.value}`, unit: f.unit, note: m.confidence === 'medium' ? 'medium confidence' : null };
}

/**
 * The share card's content (no speed, ever: PHASE2_PLAN §3.4 rule 1). Distance, ride time, corners, style title and
 * max bike lean (with "≈ est. ± x°" when ESTIMATED from a pocket); low-confidence values are left off.
 */
export function shareCardModel(input: {
  summary: RideSummary;
  title: string;
  routePoints: readonly LatLon[];
  includeRoute: boolean;
  styleTitle: string | null;
  formatDistance: (m: number) => { value: string; unit: string };
  formatDuration: (s: number) => string;
  dateText: string;
}): ShareCardModel {
  const s = input.summary;
  const stats: ShareStat[] = [];
  const dist = cardValue(s.distanceM, input.formatDistance);
  if (dist) stats.push({ label: 'Distance', ...dist });
  stats.push({ label: 'Ride time', value: input.formatDuration(s.durations.movingTimeS), unit: '', note: 'moving' });
  stats.push({ label: 'Corners', value: String(s.corners.count), unit: '', note: null });
  const lean = rideLeanView(s.lean);
  const maxL = lean.maxLeftRad;
  const maxR = lean.maxRightRad;
  const pick = (maxL.value ?? -1) >= (maxR.value ?? -1) ? maxL : maxR;
  if (pick.value != null && pick.confidence != null && pick.confidence !== 'low') {
    const estimated = lean.bike && s.lean.bike?.method === 'ESTIMATED';
    const sd = pick.sd != null ? ` ± ${formatLeanMagnitude(pick.sd)}` : '';
    stats.push({
      label: lean.bike ? 'Max bike lean' : 'Max lean (bike + rider)',
      value: `${estimated || pick.confidence === 'medium' ? '≈' : ''}${formatLeanMagnitude(pick.value)}`,
      unit: '',
      note: estimated ? `est.${sd}` : pick.confidence === 'medium' ? 'medium confidence' : null,
    });
  }
  let route: LatLon[][] | null = null;
  let routeNote: string;
  if (!input.includeRoute) routeNote = 'Route hidden';
  else if (input.routePoints.length < 2) routeNote = 'No GPS route recorded';
  else {
    const parts = trimRouteEnds(input.routePoints);
    if (partsLengthM(parts) < 200) routeNote = 'Route too short to share without showing its ends';
    else {
      route = parts;
      routeNote = `Start and end hidden (${SHARE_TRIM_M} m)`;
    }
  }
  return { title: input.title, dateText: input.dateText, stats, styleTitle: input.styleTitle, route, routeNote };
}

// ---------------------------------------------------------------------------------------------- photo timing

/**
 * Seconds into the ride a photo was taken, from EXIF `DateTimeOriginal` ("YYYY:MM:DD HH:MM:SS", local wall time) and
 * `OffsetTimeOriginal` ("+05:30") when present, else the ride's own time zone. Null when outside the ride.
 */
export function photoOffsetS(exif: Record<string, unknown> | null | undefined, ride: { startedAt: string; endedAt: string; timezone: string }): number | null {
  const raw = exif?.DateTimeOriginal ?? exif?.DateTime;
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  let utc: number | null = null;
  const off = exif?.OffsetTimeOriginal ?? exif?.OffsetTime;
  const om = typeof off === 'string' ? /^([+-])(\d{2}):?(\d{2})$/.exec(off) : null;
  if (om) utc = wall - (om[1] === '-' ? -1 : 1) * (Number(om[2]) * 60 + Number(om[3])) * 60_000;
  else utc = wallToUtc(wall, ride.timezone);
  if (utc == null) return null;
  const t = (utc - new Date(ride.startedAt).getTime()) / 1000;
  const dur = (new Date(ride.endedAt).getTime() - new Date(ride.startedAt).getTime()) / 1000;
  if (t < -60 || t > dur + 60) return null;
  return Math.max(0, Math.min(dur, t));
}

/** Local wall-clock ms (as if UTC) in `tz` → UTC ms, by two fixed-point steps on the zone offset. */
function wallToUtc(wall: number, tz: string): number | null {
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(guess).toISOString(), tz);
    if (!p) return null;
    const asWall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, new Date(guess).getUTCSeconds());
    guess += wall - asWall;
  }
  return guess;
}
