/** Mean Earth radius R₁ = (2a + b) / 3 for WGS84, in metres (IUGG). CONTRACTS §1.4. */
export const EARTH_MEAN_RADIUS_M = 6_371_008.8;

const DEG = Math.PI / 180;

/**
 * Great-circle distance by the haversine formula:
 *   d = 2R · asin( √( sin²(Δφ/2) + cos φ₁ · cos φ₂ · sin²(Δλ/2) ) )
 * Error against the WGS84 ellipsoid is below 0.5 %, which is fine for drift thresholds.
 */
export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const phi1 = lat1 * DEG;
  const phi2 = lat2 * DEG;
  const dPhi = (lat2 - lat1) * DEG;
  const dLambda = (lon2 - lon1) * DEG;
  const h = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return 2 * EARTH_MEAN_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}
