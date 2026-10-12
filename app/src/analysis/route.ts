import type { Corner, LatLon, RideExtras, RideSummary } from '@/engine/types';

import { decodePolyline } from './polyline';

/** The route to draw: `extras.route` when present, else the summary polyline (plan §2.6). Empty without GNSS. */
export function routePoints(summary: Pick<RideSummary, 'route'>, extras: Pick<RideExtras, 'route'> | null | undefined): LatLon[] {
  if (extras && extras.route.length >= 2) return extras.route;
  if (summary.route?.polyline) return decodePolyline(summary.route.polyline);
  return [];
}

export interface Projected {
  x: number;
  y: number;
}

/**
 * Equirectangular projection at the route's mean latitude, fitted (aspect preserved) into `width × height` with
 * `pad` margins. Good enough for the few-km extents of a ride; north is up.
 */
export function makeProjector(points: readonly LatLon[], width: number, height: number, pad = 12): ((p: LatLon) => Projected) | null {
  if (points.length < 2 || width <= 2 * pad || height <= 2 * pad) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let sumLat = 0;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
    sumLat += p.lat;
  }
  const k = Math.cos(((sumLat / points.length) * Math.PI) / 180);
  const spanX = Math.max((maxLon - minLon) * k, 1e-9);
  const spanY = Math.max(maxLat - minLat, 1e-9);
  const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY);
  const offX = (width - spanX * scale) / 2;
  const offY = (height - spanY * scale) / 2;
  return (p) => ({ x: offX + (p.lon - minLon) * k * scale, y: offY + (maxLat - p.lat) * scale });
}

export function projectRoute(points: readonly LatLon[], width: number, height: number, pad = 12): Projected[] {
  const f = makeProjector(points, width, height, pad);
  return f ? points.map(f) : [];
}

export type LeanBand = 'gentle' | 'moderate' | 'strong' | 'unknown';

/** Corner apex markers coloured by lean band (research §4 interim until per-point lean exists, D-A). */
export function cornerMarkers(
  corners: readonly Corner[],
): { index: number; lat: number; lon: number; direction: Corner['direction']; band: LeanBand; leanDeg: number | null; leanConfidence: Corner['maxLeanRad']['confidence'] }[] {
  return corners
    .filter((c): c is Corner & { apex: { lat: number; lon: number } } => c.apex.lat != null && c.apex.lon != null)
    .map((c) => {
      const deg = c.maxLeanRad.value == null ? null : (c.maxLeanRad.value * 180) / Math.PI;
      // Unknown lean gets its own neutral band, never 'gentle', which would read as a measured low lean (audit L12).
      const band: LeanBand = deg == null ? 'unknown' : deg < 15 ? 'gentle' : deg < 30 ? 'moderate' : 'strong';
      return { index: c.index, lat: c.apex.lat, lon: c.apex.lon, direction: c.direction, band, leanDeg: deg, leanConfidence: c.maxLeanRad.confidence };
    });
}
