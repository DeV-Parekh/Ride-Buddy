import type { Insight, InsightKey, TraitKey } from '@/engine/types';
import { formatDurationWords } from '@/format/time';

import { TRAIT_LABELS } from './style';

const traitList = (params: Record<string, number>): string => {
  const names = Object.keys(params)
    .filter((k): k is TraitKey => k in TRAIT_LABELS)
    .map((k) => TRAIT_LABELS[k].toLowerCase());
  return names.length > 0 ? names.join(', ') : 'some areas';
};

const pct = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? null : `${Math.round(v * 100)} %`);

/**
 * App copy for every core `InsightKey` (CONTRACTS §5.3; reference wording = core `InsightText.english`). Supportive,
 * personal and never about speed. A test reads the Kotlin enum so a new key without copy fails CI.
 */
export const INSIGHT_COPY: Record<InsightKey, { title: string; body: (p: Record<string, number>) => string }> = {
  EARLY_ESTIMATE: { title: 'Early estimate', body: () => 'A few more rides will make your style profile more reliable.' },
  SMOOTH_BRAKING: { title: 'Smooth braking', body: () => 'You squeezed the brakes on and eased them off progressively.' },
  ABRUPT_BRAKING_ONSET: {
    title: 'Abrupt brake starts',
    body: () => 'Your braking often started abruptly. Try a progressive squeeze for a calmer, more stable stop.',
  },
  SMOOTH_ACCELERATION: { title: 'Smooth throttle', body: () => 'Your throttle was smooth and progressive when pulling away.' },
  ABRUPT_THROTTLE: {
    title: 'Sudden throttle',
    body: () => 'Throttle openings were often sudden. Rolling it on more gradually keeps the bike settled.',
  },
  SMOOTH_CORNERING: { title: 'Smooth cornering', body: () => 'Steady lean and gentle changes of direction through the corners.' },
  CONSISTENT_CORNERS: { title: 'Consistent corners', body: () => 'You rode similar corners in a very consistent way.' },
  VARIABLE_CORNERS: {
    title: 'Corners varied',
    body: () => 'Similar corners were ridden quite differently. A consistent entry makes corners more predictable.',
  },
  BRAKING_DONE_BEFORE_TURN_IN: {
    title: 'Braking done before the turn',
    body: (p) => {
      const s = pct(p.share);
      return s ? `${s} of your corner braking was finished before turning in.` : 'Most of your corner braking was finished before turning in.';
    },
  },
  TRAIL_BRAKING_USED: {
    title: 'Light braking into turns',
    body: (p) => {
      const s = pct(p.share);
      return s ? `You carried light braking into the turn-in in ${s} of corners.` : 'You often carried light braking into the turn-in.';
    },
  },
  MID_CORNER_BRAKING_FREQUENT: {
    title: 'Braking mid-corner',
    body: () => 'You braked in the middle of several corners. Setting up earlier keeps the bike more stable.',
  },
  LEAN_BALANCE_LEFT_LESS: { title: 'Left turns: less lean', body: () => 'You leaned less in left-hand corners than in right-hand ones.' },
  LEAN_BALANCE_RIGHT_LESS: { title: 'Right turns: less lean', body: () => 'You leaned less in right-hand corners than in left-hand ones.' },
  FATIGUE_LATE_RIDE: {
    title: 'Smoothness dropped late',
    body: (p) =>
      p.onsetOffsetS !== undefined
        ? `Your smoothness dropped after about ${formatDurationWords(p.onsetOffsetS)} of riding. Consider a break on long rides.`
        : 'Your smoothness dropped late in the ride. Consider a break on long rides.',
  },
  STEADY_THROUGHOUT: { title: 'Steady to the end', body: () => 'Your riding stayed steady from start to finish.' },
  IMPROVED_VS_BASELINE: { title: 'Smoother than your recent rides', body: (p) => `Improved in: ${traitList(p)}.` },
  DECLINED_VS_BASELINE: { title: 'Less smooth than your recent rides', body: (p) => `Less smooth in: ${traitList(p)}.` },
  HARD_BRAKING_MOMENTS: {
    title: 'Hard braking moments',
    body: (p) => {
      const n = Math.round(p.count ?? 0);
      return `${n === 1 ? 'There was 1 hard stop' : `There were ${n} hard stops`}. Leaving more space ahead reduces the need for them.`;
    },
  },
};

export interface InsightView {
  key: InsightKey;
  title: string;
  body: string;
  confidence: Insight['confidence'];
}

export function insightViews(insights: readonly Insight[]): InsightView[] {
  return insights
    .filter((i) => i.key in INSIGHT_COPY)
    .map((i) => {
      const copy = INSIGHT_COPY[i.key];
      return { key: i.key, title: copy.title, body: copy.body(i.params), confidence: i.confidence };
    });
}
