import { describe, expect, it } from "vitest";
import { EARTH_MEAN_RADIUS_M, haversineM } from "../../src/group/geo";

// Independent reference for short distances on the WGS84 ellipsoid: local radii of curvature
// M (meridian) and N (prime vertical), d ≈ √((M·Δφ)² + (N·cos φ·Δλ)²).
const A = 6_378_137;
const E2 = 0.00669437999014;
function ellipsoidLocalM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const phi = (((lat1 + lat2) / 2) * Math.PI) / 180;
  const w = Math.sqrt(1 - E2 * Math.sin(phi) ** 2);
  const m = (A * (1 - E2)) / w ** 3;
  const n = A / w;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLambda = ((lon2 - lon1) * Math.PI) / 180;
  return Math.hypot(m * dPhi, n * Math.cos(phi) * dLambda);
}

describe("haversineM", () => {
  it("is exact on the sphere: one degree of latitude = 2πR/360", () => {
    expect(haversineM(12, 77, 13, 77)).toBeCloseTo((2 * Math.PI * EARTH_MEAN_RADIUS_M) / 360, 6);
  });

  it("is symmetric and zero for identical points", () => {
    expect(haversineM(12.97, 77.59, 12.97, 77.59)).toBe(0);
    expect(haversineM(12.97, 77.59, 13.1, 77.7)).toBeCloseTo(haversineM(13.1, 77.7, 12.97, 77.59), 9);
  });

  it("stays within 0.6 % of the WGS84 ellipsoid at drift-threshold ranges in India", () => {
    // The sphere/ellipsoid difference peaks at ~0.56 % for north-south lines near the equator.
    const cases: Array<[number, number, number, number]> = [
      [12.9716, 77.5946, 12.9896, 77.5946], // Bengaluru, ~2 km N
      [12.9716, 77.5946, 12.9716, 77.6131], // Bengaluru, ~2 km E
      [19.076, 72.8777, 19.1, 72.9], // Mumbai, diagonal ~3.5 km
      [32.2432, 77.1892, 32.33, 77.3], // Manali, ~14 km
      [8.5241, 76.9366, 8.5, 76.95], // Thiruvananthapuram
    ];
    for (const [a, b, c, d] of cases) {
      const reference = ellipsoidLocalM(a, b, c, d);
      expect(Math.abs(haversineM(a, b, c, d) - reference) / reference).toBeLessThan(0.006);
    }
  });

  it("handles antimeridian crossings and antipodes without NaN", () => {
    expect(haversineM(0, 179.9999, 0, -179.9999)).toBeLessThan(30);
    expect(haversineM(0, 0, 0, 180)).toBeCloseTo(Math.PI * EARTH_MEAN_RADIUS_M, 3);
  });
});
