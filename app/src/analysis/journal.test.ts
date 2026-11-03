import { fixtureRideResult } from '@/test/fixtures';
import type { LatLon, RideSummary } from '@/engine/types';
import { formatDistance } from '@/format/units';

import { haversineM } from './fuel';
import { cleanTags, partsLengthM, photoOffsetS, shareCardModel, SHARE_TRIM_M, trimRouteEnds } from './journal';
import { routePoints } from './route';

const P0 = { lat: 13.0827, lon: 80.2707 };
const at = (northM: number, eastM: number): LatLon => ({ lat: P0.lat + northM / 111_195, lon: P0.lon + eastM / (111_195 * Math.cos((P0.lat * Math.PI) / 180)) });

/** A straight line north with a point every `step` metres. */
function line(lengthM: number, step = 50): LatLon[] {
  const out: LatLon[] = [];
  for (let m = 0; m <= lengthM; m += step) out.push(at(m, 0));
  return out;
}

function minDistToEnds(parts: LatLon[][], start: LatLon, end: LatLon): number {
  let min = Infinity;
  for (const p of parts.flat()) min = Math.min(min, haversineM(p, start), haversineM(p, end));
  return min;
}

describe('A9 privacy trimming of the share-card route', () => {
  it('never keeps a point within 500 m of the start or the end', () => {
    const pts = line(5000);
    const parts = trimRouteEnds(pts);
    expect(parts).toHaveLength(1);
    expect(minDistToEnds(parts, pts[0] as LatLon, pts[pts.length - 1] as LatLon)).toBeGreaterThanOrEqual(SHARE_TRIM_M - 0.01);
    // The cut is interpolated on the 500 m circle, not at the next sample.
    expect(minDistToEnds(parts, pts[0] as LatLon, pts[pts.length - 1] as LatLon)).toBeLessThan(SHARE_TRIM_M + 1);
    expect(partsLengthM(parts)).toBeCloseTo(4000, -1);
  });

  it('splits a loop that passes home mid-ride, and hides a ride that returns home entirely near the start', () => {
    // Out 3 km north, east 2 km, back south past the start (within 300 m), on to 3 km south.
    const pts: LatLon[] = [];
    for (let m = 0; m <= 3000; m += 50) pts.push(at(m, 0));
    for (let e = 50; e <= 300; e += 50) pts.push(at(3000, e));
    for (let m = 2950; m >= -3000; m -= 50) pts.push(at(m, 300));
    const parts = trimRouteEnds(pts);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(minDistToEnds(parts, pts[0] as LatLon, pts[pts.length - 1] as LatLon)).toBeGreaterThanOrEqual(SHARE_TRIM_M - 0.01);
    expect(trimRouteEnds(line(800))).toEqual([]);
    expect(trimRouteEnds([P0])).toEqual([]);
  });

  it('holds on the real fixture route', () => {
    const r = fixtureRideResult('pocket-twisty');
    const pts = routePoints(r.summary, r.extras);
    const parts = trimRouteEnds(pts);
    const first = pts[0] as LatLon;
    const last = pts[pts.length - 1] as LatLon;
    expect(parts.length).toBeGreaterThan(0);
    expect(minDistToEnds(parts, first, last)).toBeGreaterThanOrEqual(SHARE_TRIM_M - 0.01);
  });
});

function model(summary: RideSummary, points: readonly LatLon[], includeRoute = true) {
  return shareCardModel({
    summary,
    title: 'Morning ride',
    routePoints: points,
    includeRoute,
    styleTitle: null,
    formatDistance: (m) => formatDistance(m, 'metric'),
    formatDuration: (s) => `${Math.round(s / 60)} min`,
    dateText: '3 Nov',
  });
}

describe('A9 share card content', () => {
  it('never contains speed and labels an ESTIMATED (pocket) bike lean "≈ … est. ±"', () => {
    const r = fixtureRideResult('pocket-twisty');
    const m = model(r.summary, routePoints(r.summary, r.extras));
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/speed|km\/h|mph/i);
    const lean = m.stats.find((s) => s.label === 'Max bike lean');
    expect(r.summary.lean.bike?.method).toBe('ESTIMATED');
    expect(lean?.value.startsWith('≈')).toBe(true);
    expect(lean?.note).toMatch(/^est\. ± /);
    expect(m.stats.find((s) => s.label === 'Distance')?.value).toBe('5.9');
    expect(m.routeNote).toMatch(/hidden \(500 m\)/);
  });

  it('shows a MEASURED (mounted) bike lean without the estimate mark', () => {
    const r = fixtureRideResult('mounted-twisty');
    const m = model(r.summary, routePoints(r.summary, r.extras));
    const lean = m.stats.find((s) => s.label === 'Max bike lean');
    expect(r.summary.lean.bike?.method).toBe('MEASURED');
    if (lean) {
      expect(lean.note === null || !lean.note.startsWith('est.')).toBe(true);
      expect(lean.value.startsWith('≈')).toBe(lean.note === 'medium confidence');
    }
  });

  it('a ride without GPS has no distance and no route, and says why', () => {
    const r = fixtureRideResult('no-gnss');
    const m = model(r.summary, routePoints(r.summary, r.extras));
    expect(m.stats.find((s) => s.label === 'Distance')).toBeUndefined();
    expect(m.route).toBeNull();
    expect(m.routeNote).toBe('No GPS route recorded');
  });

  it('leaves low-confidence values off the card, and a too-short route off entirely', () => {
    const r = fixtureRideResult('short-no-corners');
    r.summary.distanceM.confidence = 'low';
    const m = model(r.summary, routePoints(r.summary, r.extras));
    expect(m.stats.find((s) => s.label === 'Distance')).toBeUndefined();
    expect(m.route).toBeNull();
    expect(m.routeNote).toMatch(/too short/);
    expect(model(r.summary, line(5000), false).routeNote).toBe('Route hidden');
  });
});

describe('A9 tags and photo timing', () => {
  it('keeps only known tags in a fixed order', () => {
    expect(cleanTags(['tour', 'bogus', 'rain', 'rain'])).toEqual(['rain', 'tour']);
  });

  it('places a photo on the ride timeline from EXIF (with offset, or the ride zone)', () => {
    const ride = { startedAt: '2026-11-03T01:00:00.000Z', endedAt: '2026-11-03T03:00:00.000Z', timezone: 'Asia/Kolkata' };
    // 07:00 IST = 01:30 UTC → 30 min in.
    expect(photoOffsetS({ DateTimeOriginal: '2026:11:03 07:00:00', OffsetTimeOriginal: '+05:30' }, ride)).toBe(1800);
    expect(photoOffsetS({ DateTimeOriginal: '2026:11:03 07:00:00' }, ride)).toBe(1800);
    expect(photoOffsetS({ DateTimeOriginal: '2026:11:03 12:00:00' }, ride)).toBeNull();
    expect(photoOffsetS(null, ride)).toBeNull();
    expect(photoOffsetS({ DateTimeOriginal: 'yesterday' }, ride)).toBeNull();
  });
});
