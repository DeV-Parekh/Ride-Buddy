import type { Confidence, RidingStyleProfile, Trait, TraitBand, TraitKey } from '@/engine/types';
import { atLeast } from '@/format/confidence';

export const TRAIT_LABELS: Record<TraitKey, string> = {
  brakingSmoothness: 'Braking smoothness',
  accelerationSmoothness: 'Throttle smoothness',
  corneringSmoothness: 'Cornering smoothness',
  cornerConsistency: 'Corner consistency',
  overallSmoothness: 'Overall smoothness',
};

export const BAND_LABELS: Record<TraitBand, string> = {
  EXCELLENT: 'Excellent',
  GOOD: 'Good',
  FAIR: 'Fair',
  DEVELOPING: 'Developing',
};

const BAND_RANK: Record<TraitBand, number> = { DEVELOPING: 0, FAIR: 1, GOOD: 2, EXCELLENT: 3 };

export function bandAtLeast(b: TraitBand | null | undefined, min: TraitBand): boolean {
  return b != null && BAND_RANK[b] >= BAND_RANK[min];
}

/** A trait is an "early estimate" with fewer than 8 events or low confidence (plan §3.4 rule 2). */
export function isEarlyEstimate(t: Trait): boolean {
  return t.basisCount < 8 || t.confidence === 'low' || t.confidence === null;
}

export interface StyleTitle {
  title: string;
  subtitle: string;
  /** False when the profile is not reliable enough for a title yet. */
  formed: boolean;
}

const FORMING: StyleTitle = {
  title: 'Your style is forming',
  subtitle: 'Ride more — a few longer rides with corners make your style card reliable.',
  formed: false,
};

/**
 * Deterministic style title (plan §3.4 rule 3) over trait **bands** and braking-timing **shares** only. It never
 * uses speed. Needs overall smoothness with ≥ medium confidence; otherwise "Your style is forming".
 */
export function styleTitle(p: RidingStyleProfile | null | undefined): StyleTitle {
  if (!p) return FORMING;
  const t = p.traits;
  const ok = (x: Trait) => atLeast(x.confidence, 'medium') && x.band !== null && !isEarlyEstimate(x);
  if (!ok(t.overallSmoothness)) return FORMING;
  const bt = p.brakingTiming;
  const overall = t.overallSmoothness.band;
  const braking = ok(t.brakingSmoothness) ? t.brakingSmoothness.band : null;
  const throttle = ok(t.accelerationSmoothness) ? t.accelerationSmoothness.band : null;
  const cornering = ok(t.corneringSmoothness) ? t.corneringSmoothness.band : null;
  const consistency = ok(t.cornerConsistency) ? t.cornerConsistency.band : null;
  const braked = bt.beforeTurnInShare + bt.trailBrakingShare + bt.midCornerShare;

  if (overall === 'EXCELLENT' && bandAtLeast(consistency, 'GOOD')) {
    return { title: 'Smooth & Consistent', subtitle: 'Calm inputs and corners ridden the same way each time.', formed: true };
  }
  if (bt.trailBrakingShare >= 0.15 && bandAtLeast(braking, 'GOOD')) {
    return { title: 'Trail-Braking Technician', subtitle: 'You carry light, smooth braking into the turn-in.', formed: true };
  }
  if (braked > 0 && bt.beforeTurnInShare / braked >= 0.7 && bandAtLeast(braking, 'GOOD')) {
    return { title: 'Set-Up-Early Rider', subtitle: 'Braking done before the turn, so the bike is settled through the corner.', formed: true };
  }
  if (bandAtLeast(cornering, 'EXCELLENT')) {
    return { title: 'Flowing Corner Rider', subtitle: 'Steady lean and gentle changes of direction.', formed: true };
  }
  if (bandAtLeast(throttle, 'EXCELLENT') && bandAtLeast(braking, 'GOOD')) {
    return { title: 'Gentle Hands', subtitle: 'Progressive throttle and brakes keep the bike settled.', formed: true };
  }
  if (bt.midCornerShare >= 0.2) {
    return { title: 'Mid-Corner Adjuster', subtitle: 'You often brake inside corners — setting up earlier will feel calmer.', formed: true };
  }
  if (braking === 'DEVELOPING' || throttle === 'DEVELOPING') {
    return { title: 'Lively Inputs', subtitle: 'Brakes or throttle are often applied abruptly — smoother inputs are the next step.', formed: true };
  }
  if (bandAtLeast(overall, 'GOOD')) {
    return { title: 'Steady Rider', subtitle: 'Smooth, controlled riding overall.', formed: true };
  }
  return { title: 'Building Smoothness', subtitle: 'Your inputs are getting smoother — watch the trends below.', formed: true };
}

export interface BrakingTimingSegment {
  key: keyof RidingStyleProfile['brakingTiming'];
  label: string;
  share: number;
}

export function brakingTimingSegments(p: RidingStyleProfile): BrakingTimingSegment[] {
  const bt = p.brakingTiming;
  return [
    { key: 'beforeTurnInShare', label: 'Before turn-in', share: bt.beforeTurnInShare },
    { key: 'trailBrakingShare', label: 'Trail braking', share: bt.trailBrakingShare },
    { key: 'midCornerShare', label: 'Mid-corner', share: bt.midCornerShare },
    { key: 'noBrakingShare', label: 'No braking', share: bt.noBrakingShare },
  ];
}

/** "You leaned 12 % less to the left" style description of `leftRightBalance` (CONTRACTS §5.3 sign). */
export function leanBalanceText(balance: number | null): string | null {
  if (balance == null || !Number.isFinite(balance)) return null;
  const pct = Math.round(Math.abs(balance) * 100);
  if (pct < 10) return 'Balanced: similar lean to both sides.';
  return balance > 0 ? `${pct} % less lean in left-hand corners than right-hand ones.` : `${pct} % less lean in right-hand corners than left-hand ones.`;
}

/** Trait delta vs own baseline in plain words. */
export function deltaText(delta: number | undefined, conf: Confidence | null): string | null {
  if (delta === undefined || !Number.isFinite(delta) || !atLeast(conf, 'medium')) return null;
  const d = Math.round(delta);
  if (Math.abs(d) < 3) return 'About the same as your recent rides';
  return d > 0 ? `${d} points smoother than your recent rides` : `${Math.abs(d)} points below your recent rides`;
}
