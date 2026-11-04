/**
 * Gear from engine speed vs road speed (docs/research/app.md §16.4). In gear n with the clutch engaged the ratio
 * k = rpm / v (rpm per m/s) is a constant of the bike (primary × gear n × final drive × 60 / wheel circumference), so
 * steady riding forms one tight cluster of k per gear; 1st gear has the largest k. The bike's ratios are not known, so
 * they are learned from the rider's own riding: a log-spaced histogram of k from steady samples, peaks = gears.
 *
 * Honesty rules:
 * - no gear below 3 m/s, under 1,000 rpm, while the ratio is changing (shift, clutch slip) or when k matches no
 *   learned gear (clutch in, neutral, wheelspin): `null`, never a guess;
 * - the number is the position among the gears **seen so far**: until every gear has been used it may be too low
 *   (if 1st was never seen, "1" is really 2nd). The result says how many gears are known; confidence stays `low`
 *   with fewer than 4, `medium` at most with road speed from GPS (≈ 1 s lag against RPM), `high` only with the bike's
 *   own speed PID, ≥ 4 learned gears and a match within 2 %.
 */

export type GearConfidence = 'high' | 'medium' | 'low';

export interface GearEstimate {
  /** 1 = the gear with the most rpm per km/h seen so far. */
  gear: number;
  gearsSeen: number;
  confidence: GearConfidence;
  /** Relative distance of the current ratio from the gear's learned ratio. */
  mismatch: number;
}

export interface LearnedGears {
  /** Learned rpm per m/s, largest first (1st gear first). */
  ratios: number[];
  samples: number;
}

const BIN = 0.015; // 1.5 % wide log bins
const MIN_PEAK_SAMPLES = 12;
const MIN_SEPARATION = 0.06; // adjacent gears differ by ≥ ~8 % on bikes; peaks closer than 6 % are one gear
const STEADY = 0.03; // consecutive ratios within 3 % → steady (clutch engaged, no shift)
const MATCH = 0.04;
const MIN_SPEED = 3; // m/s
const MIN_RPM = 1000;
const MAX_SAMPLES = 20_000;

export class GearEstimator {
  private readonly bins = new Map<number, { n: number; sumLog: number }>();
  private total = 0;
  private last: { t: number; k: number } | null = null;
  private cached: LearnedGears | null = null;

  constructor(initial?: LearnedGears | null) {
    if (initial && initial.ratios.length > 0) {
      // A previous session's gears seed the histogram (weight = MIN_PEAK_SAMPLES each).
      for (const r of initial.ratios) this.addToBin(Math.log(r), MIN_PEAK_SAMPLES);
    }
  }

  private addToBin(logK: number, n: number) {
    const b = Math.round(logK / BIN);
    const cur = this.bins.get(b) ?? { n: 0, sumLog: 0 };
    cur.n += n;
    cur.sumLog += logK * n;
    this.bins.set(b, cur);
    this.total += n;
    this.cached = null;
  }

  /** One paired reading (RPM and road speed from the same moment). Returns true when it was steady and learned. */
  add(tMs: number, rpm: number | null, speedMps: number | null): boolean {
    if (rpm === null || speedMps === null || !Number.isFinite(rpm) || !Number.isFinite(speedMps)) return false;
    if (speedMps < MIN_SPEED || rpm < MIN_RPM) {
      this.last = null;
      return false;
    }
    const k = rpm / speedMps;
    const prev = this.last;
    this.last = { t: tMs, k };
    if (!prev || tMs - prev.t > 2_000 || Math.abs(k / prev.k - 1) > STEADY) return false;
    if (this.total >= MAX_SAMPLES) return false;
    this.addToBin(Math.log(k), 1);
    return true;
  }

  learned(): LearnedGears {
    if (this.cached) return this.cached;
    const keys = [...this.bins.keys()].sort((a, b) => a - b);
    const smoothed = keys.map((b) => ({ b, n: (this.bins.get(b - 1)?.n ?? 0) + (this.bins.get(b)?.n ?? 0) + (this.bins.get(b + 1)?.n ?? 0) }));
    const peaks: { logK: number; n: number }[] = [];
    for (const { b, n } of smoothed) {
      const left = smoothed.find((x) => x.b === b - 1)?.n ?? 0;
      const right = smoothed.find((x) => x.b === b + 1)?.n ?? 0;
      if (n < MIN_PEAK_SAMPLES || n < left || n < right) continue;
      // centre: weighted mean of the bin and its neighbours
      let w = 0;
      let s = 0;
      for (const d of [-1, 0, 1]) {
        const x = this.bins.get(b + d);
        if (x) {
          w += x.n;
          s += x.sumLog;
        }
      }
      const logK = s / w;
      const near = peaks.find((p) => Math.abs(p.logK - logK) < MIN_SEPARATION);
      if (near) {
        if (n > near.n) {
          near.logK = logK;
          near.n = n;
        }
        continue;
      }
      peaks.push({ logK, n });
    }
    const ratios = peaks.map((p) => Math.exp(p.logK)).sort((a, b) => b - a);
    this.cached = { ratios, samples: this.total };
    return this.cached;
  }

  /** The gear for a reading, or null (see the class comment). [speedFromBike]: VEHICLE_SPEED PID, not GPS. */
  estimate(rpm: number | null, speedMps: number | null, speedFromBike: boolean): GearEstimate | null {
    if (rpm === null || speedMps === null || speedMps < MIN_SPEED || rpm < MIN_RPM) return null;
    const { ratios } = this.learned();
    if (ratios.length === 0) return null;
    const k = rpm / speedMps;
    let best = -1;
    let mismatch = Infinity;
    ratios.forEach((r, i) => {
      const m = Math.abs(k / r - 1);
      if (m < mismatch) {
        mismatch = m;
        best = i;
      }
    });
    if (best < 0 || mismatch > MATCH) return null;
    let confidence: GearConfidence = 'low';
    if (ratios.length >= 4) confidence = speedFromBike && mismatch <= 0.02 ? 'high' : 'medium';
    if (!speedFromBike && confidence === 'high') confidence = 'medium';
    return { gear: best + 1, gearsSeen: ratios.length, confidence, mismatch };
  }
}
