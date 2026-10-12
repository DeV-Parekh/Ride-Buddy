import { View } from 'react-native';

import { leanMethodLabel, rideLeanView } from '@/analysis/dataQuality';

import { BAND_LABELS, brakingTimingSegments, deltaText, isEarlyEstimate, leanBalanceText, styleTitle, TRAIT_LABELS } from '@/analysis/style';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge, ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Bar, Divider } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { radius, space } from '@/design/tokens';
import { TRAIT_KEYS, type RideSummary, type RidingStyleProfile, type Trait, type TraitBand, type TraitKey } from '@/engine/types';
import { displayMeasured } from '@/format/confidence';
import { formatDurationWords } from '@/format/time';
import { formatLeanMagnitude, formatNumber } from '@/format/units';

const BAND_TONE: Record<TraitBand, 'ok' | 'accent' | 'warn' | 'text2'> = { EXCELLENT: 'ok', GOOD: 'accent', FAIR: 'warn', DEVELOPING: 'text2' };

function BandPill({ band, muted }: { band: TraitBand | null; muted: boolean }) {
  const { colors } = useTheme();
  const tone = band ? BAND_TONE[band] : 'text2';
  return (
    <View style={{ borderRadius: radius.pill, borderWidth: 1.5, borderColor: muted ? colors.text3 : colors[tone], paddingHorizontal: space.sm, paddingVertical: 2 }}>
      <Text variant="label" weight="700" tone={muted ? 'text3' : tone}>
        {band ? BAND_LABELS[band] : 'n/a'}
      </Text>
    </View>
  );
}

/** A trait row: band pill + the rider's own score + confidence; "early estimate" when the basis is small (plan §3.4). */
export function TraitRow({ traitKey, trait, delta }: { traitKey: TraitKey; trait: Trait; delta?: number | undefined }) {
  const { colors } = useTheme();
  const early = isEarlyEstimate(trait);
  const vs = deltaText(delta, trait.confidence);
  return (
    <View
      style={{ gap: space.xxs }}
      accessible
      accessibilityLabel={`${TRAIT_LABELS[traitKey]}: ${trait.band ? BAND_LABELS[trait.band] : 'not available'}${trait.score != null ? `, score ${trait.score} of 100` : ''}${early ? ', early estimate' : ''}${vs ? `, ${vs}` : ''}`}
      testID={`trait-${traitKey}`}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
        <Text weight="600" style={{ flex: 1 }}>
          {TRAIT_LABELS[traitKey]}
        </Text>
        <BandPill band={trait.band} muted={early} />
        <Text variant="headline" numeric tone={early ? 'text3' : 'text'} style={{ minWidth: 36, textAlign: 'right' }}>
          {trait.score ?? '—'}
        </Text>
      </View>
      <Bar ratio={(trait.score ?? 0) / 100} color={early ? colors.text3 : undefined} height={8} />
      <View style={{ flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' }}>
        {early ? (
          <Text variant="caption" tone="text3">
            early estimate · {trait.basisCount} event{trait.basisCount === 1 ? '' : 's'}
          </Text>
        ) : (
          <ConfidenceBadge confidence={trait.confidence} />
        )}
        {vs ? (
          <Text variant="caption" tone="text2">
            {vs}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function BrakingTimingBar({ profile }: { profile: RidingStyleProfile }) {
  const { colors } = useTheme();
  const segs = brakingTimingSegments(profile);
  const segColors = [colors.ok, colors.accent, colors.danger, colors.text3];
  const total = segs.reduce((a, s) => a + s.share, 0);
  if (total <= 0) return <Text tone="text2">No corners yet to describe your braking timing.</Text>;
  return (
    <View style={{ gap: space.xs }} testID="braking-timing">
      <View style={{ flexDirection: 'row', height: 18, borderRadius: 9, overflow: 'hidden', backgroundColor: colors.surface2 }}>
        {segs.map((s, i) => (s.share > 0 ? <View key={s.key} style={{ flex: s.share, backgroundColor: segColors[i] }} /> : null))}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
        {segs.map((s, i) => (
          <View key={s.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }} accessible accessibilityLabel={`${s.label} ${Math.round(s.share * 100)} percent of corners`}>
            <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: segColors[i] }} />
            <Text variant="caption" tone="text2">
              {s.label} {Math.round(s.share * 100)} %
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/** The style card at the top of the analysis (plan §3.4 rule 3). Titles come from bands and braking shares only. */
export function StyleCard({ profile, lean }: { profile: RidingStyleProfile; lean?: RideSummary['lean'] | undefined }) {
  const t = styleTitle(profile);
  const lu = profile.leanUsage;
  const leanFmt = (v: number) => ({ value: formatLeanMagnitude(v), unit: '' });
  // Max lean comes from the ride summary with its confidence, so it matches the summary screen (audit M12).
  // With v1.8 results the maxima are bike lean (rideLeanView); median/p95 stay effective lean (core leanUsage).
  const view = lean ? rideLeanView(lean) : null;
  const maxL = displayMeasured('Max left', view ? view.maxLeftRad : { value: lu.maxLeftRad, confidence: null, sd: null }, leanFmt, { nullReason: 'not enough data' });
  const maxR = displayMeasured('Max right', view ? view.maxRightRad : { value: lu.maxRightRad, confidence: null, sd: null }, leanFmt, { nullReason: 'not enough data' });
  const balance = leanBalanceText(lu.leftRightBalance);
  return (
    <Card testID="style-card">
      <Text variant="label" tone="text2">
        Your riding style
      </Text>
      <Text variant="display" tone={t.formed ? 'accent' : 'text'}>
        {t.title}
      </Text>
      <Text tone="text2">{t.subtitle}</Text>
      <Divider />
      {TRAIT_KEYS.map((k) => (
        <TraitRow key={k} traitKey={k} trait={profile.traits[k]} delta={profile.vsBaseline?.traitDeltas[k]} />
      ))}
      <Divider />
      <Text variant="headline">Braking timing in corners</Text>
      <BrakingTimingBar profile={profile} />
      <Divider />
      <Text variant="headline">Lean usage</Text>
      <Text variant="caption" tone="text3">
        {lean ? leanMethodLabel(lean.method) : 'effective lean (bike + rider)'} · while moving, straights included
        {view?.bike ? ' · max left/right are bike lean' : ''}
      </Text>
      <View style={{ flexDirection: 'row', gap: space.lg, flexWrap: 'wrap' }}>
        <View>
          <Text variant="label" tone="text2">
            Median
          </Text>
          <Text variant="title" numeric>
            {formatLeanMagnitude(lu.p50Rad)}
          </Text>
        </View>
        <View>
          <Text variant="label" tone="text2">
            95 % of the time below
          </Text>
          <Text variant="title" numeric>
            {formatLeanMagnitude(lu.p95Rad)}
          </Text>
        </View>
        <ConfidenceValue label="Max left" display={maxL} />
        <ConfidenceValue label="Max right" display={maxR} />
      </View>
      {balance ? <Text tone="text2">{balance}</Text> : null}
      {profile.vsBaseline ? (
        <Text variant="caption" tone="text3">
          Compared with your own last 30 days of riding — never with other riders.
        </Text>
      ) : null}
    </Card>
  );
}

export function FatigueCard({ profile }: { profile: RidingStyleProfile }) {
  const f = profile.fatigue;
  if (!f.evaluated) return null;
  const pct = (v: number | null) => {
    if (v == null) return '—';
    const r = Math.round(v);
    return `${r > 0 ? '+' : ''}${formatNumber(r, 0)} %`;
  };
  return (
    <Card title={f.detected ? 'Late-ride fatigue' : 'Steady to the end'} right={<ConfidenceBadge confidence={f.confidence} />} testID="fatigue-card">
      <Text tone="text2">
        {f.detected
          ? 'Your inputs got less smooth in the last third of the ride compared with the first third.'
          : 'Your smoothness and consistency held up from the first third of the ride to the last.'}
      </Text>
      <View style={{ flexDirection: 'row', gap: space.xl }}>
        <View>
          <Text variant="label" tone="text2">
            Smoothness
          </Text>
          <Text variant="title" numeric tone={(f.smoothnessDeltaPct ?? 0) <= -10 ? 'warn' : 'text'}>
            {pct(f.smoothnessDeltaPct)}
          </Text>
        </View>
        <View>
          <Text variant="label" tone="text2">
            Consistency
          </Text>
          <Text variant="title" numeric tone={(f.consistencyDeltaPct ?? 0) <= -10 ? 'warn' : 'text'}>
            {pct(f.consistencyDeltaPct)}
          </Text>
        </View>
        {f.onsetOffsetS != null ? (
          <View>
            <Text variant="label" tone="text2">
              From about
            </Text>
            <Text variant="title" numeric>
              {formatDurationWords(f.onsetOffsetS)}
            </Text>
          </View>
        ) : null}
      </View>
      {f.detected ? <Text tone="text2">On long rides, a short break every 60–90 minutes helps you stay sharp.</Text> : null}
    </Card>
  );
}
