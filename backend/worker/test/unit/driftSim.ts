/** Scripted multi-rider traces for drift tests: a straight road heading north near Bengaluru. */
import type { DriftMember, DriftParams } from "../../src/group/drift";
import { EARTH_MEAN_RADIUS_M } from "../../src/group/geo";

export const BASE = { lat: 12.9716, lon: 77.5946 };
const M_PER_DEG_LAT = (2 * Math.PI * EARTH_MEAN_RADIUS_M) / 360;

export const PARAMS: DriftParams = {
  thresholdM: 2000,
  clearRatio: 0.8,
  confirmMs: 20_000,
  clearConfirmMs: 10_000,
  freshMs: 15_000,
  maxPosAgeMs: 60_000,
  reraiseCooldownMs: 60_000,
};

/** Deterministic PRNG (mulberry32) so noisy traces are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal sample (Box–Muller). */
export function gaussian(random: () => number): number {
  const u = Math.max(random(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/** Point `northM`/`eastM` metres from BASE. */
export function at(northM: number, eastM = 0): { lat: number; lon: number } {
  return {
    lat: BASE.lat + northM / M_PER_DEG_LAT,
    lon: BASE.lon + eastM / (M_PER_DEG_LAT * Math.cos((BASE.lat * Math.PI) / 180)),
  };
}

export interface RiderState {
  userId: string;
  joinOrder: number;
  northM: number;
  eastM?: number;
  speedMps: number;
  hAccM?: number;
  connected?: boolean;
  /** Timestamp of the last fix; defaults to "now" (fresh). */
  fixTsMs?: number;
}

export function members(nowMs: number, riders: RiderState[], noiseSigmaM = 0, random = rng(1)): DriftMember[] {
  return riders.map((r) => {
    const n = r.northM + noiseSigmaM * gaussian(random);
    const e = (r.eastM ?? 0) + noiseSigmaM * gaussian(random);
    return {
      userId: r.userId,
      joinOrder: r.joinOrder,
      connected: r.connected ?? true,
      pos: { ...at(n, e), hAccM: r.hAccM ?? 5, speedMps: r.speedMps, tsMs: r.fixTsMs ?? nowMs },
    };
  });
}

export function uid(n: number): string {
  return `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}
