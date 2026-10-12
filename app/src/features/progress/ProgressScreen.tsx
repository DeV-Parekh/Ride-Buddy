import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { BAND_LABELS, TRAIT_LABELS, styleTitle } from '@/analysis/style';
import { useRolling, useSettings, useStats, useTraitHistory, useTrends } from '@/data/hooks';
import type { RideProfileEntry } from '@/data/repositories/styleProfileRepository';
import { Card } from '@/design/components/Card';
import { ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Icon } from '@/design/components/Icon';
import { Grid, ListRow, Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space, touch } from '@/design/tokens';
import { TRAIT_KEYS, type RidingStyleProfile, type TraitKey } from '@/engine/types';
import { atLeast, displayMeasured } from '@/format/confidence';
import { formatDurationWords, formatShortDate } from '@/format/time';
import { formatDistance, formatLeanMagnitude, formatNumber } from '@/format/units';
import { TraitTrend, type TrendPoint } from '@/features/charts/TraitTrend';
import { WeeklyBars } from '@/features/charts/WeeklyBars';

import { RiderLicence, ThemeSwatches } from './RiderLicence';

type Range = '4w' | '3m' | 'all';
type Metric = 'distance' | 'time' | 'corners';

/** Range bounds; `all` starts at the earliest plausible ride date. Exported for tests. */
export function rangeBounds(range: Range, now: Date): { from: string; to: string; bucket: 'week' | 'month' } {
  const to = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  if (range === '4w') return { from: new Date(now.getTime() - 27 * 24 * 3600 * 1000).toISOString(), to, bucket: 'week' };
  if (range === '3m') return { from: new Date(now.getTime() - 90 * 24 * 3600 * 1000).toISOString(), to, bucket: 'week' };
  return { from: new Date(now.getTime() - 365 * 24 * 3600 * 1000).toISOString(), to, bucket: 'month' };
}

/** Trait points per ride, oldest first: filled when the trait is at least medium confidence (plan §3.4 rule 9). */
export function traitPoints(entries: readonly RideProfileEntry[], trait: TraitKey): TrendPoint[] {
  return entries.map((e, i) => {
    const t = e.profile.traits[trait];
    return { i, score: t.score, strong: atLeast(t.confidence, 'medium') && t.basisCount >= 8 };
  });
}

function ProgressDeltas({ rolling }: { rolling: RidingStyleProfile }) {
  const deltas = rolling.progress?.traitDeltas;
  if (!deltas) {
    return <Text tone="text2">Ride for a few weeks to compare your last 30 days with the 30 days before.</Text>;
  }
  return (
    <View style={{ gap: space.xs }}>
      {TRAIT_KEYS.map((k) => {
        const d = deltas[k];
        if (d === undefined) return null;
        const r = Math.round(d);
        return (
          <View key={k} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text tone="text2">{TRAIT_LABELS[k]}</Text>
            <Text weight="700" tone={r >= 3 ? 'ok' : r <= -3 ? 'warn' : 'text'} numeric>
              {r > 0 ? `+${r}` : r} pts
            </Text>
          </View>
        );
      })}
      <Text variant="caption" tone="text3">
        Last 30 days vs the 30 days before ({rolling.progress?.previousWindowRideCount ?? 0} earlier rides).
      </Text>
    </View>
  );
}

/**
 * Rider (design round 4/5; research §7.10): the rider licence, theme switcher and settings, then own totals, weekly
 * bars, trait trends and the rolling profile vs the previous 30 days. Only against your own rides. No speed.
 */
export default function ProgressScreen() {
  const router = useRouter();
  const units = useSettings().data?.units ?? 'metric';
  const [range, setRange] = useState<Range>('4w');
  const [metric, setMetric] = useState<Metric>('distance');
  const [trait, setTrait] = useState<TraitKey>('overallSmoothness');
  const b = rangeBounds(range, new Date());
  const stats = useStats({ from: b.from, to: b.to }).data;
  const allTime = useStats({}).data;
  const trends = useTrends({ from: b.from, to: b.to }, b.bucket).data ?? [];
  const history = useTraitHistory({ from: b.from, to: b.to }).data ?? [];
  const rolling = useRolling('ROLLING_30D').data;

  const values = trends.map((t) => (metric === 'distance' ? (t.distanceM.value ?? 0) / 1000 : metric === 'time' ? t.movingTimeS / 3600 : t.cornerCount));
  const labels = trends.map((t) => formatShortDate(`${t.start}T12:00:00.000Z`, 'UTC'));
  const fmt = (v: number) => (metric === 'distance' ? formatNumber(units === 'metric' ? v : v / 1.609344, 0) : metric === 'time' ? `${v.toFixed(1)} h` : formatNumber(v, 0));
  const rt = styleTitle(rolling);

  return (
    <Screen testID="progress">
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' }}>
        <View style={{ gap: 2 }}>
          <Text variant="tag" tone="text3">
            Rider
          </Text>
          <Text variant="display" accessibilityRole="header">
            Your riding
          </Text>
        </View>
        <Pressable
          onPress={() => router.push('/settings')}
          accessibilityRole="button"
          accessibilityLabel="Settings"
          testID="rider-settings"
          hitSlop={8}
          style={{ width: touch.min, height: touch.min, alignItems: 'center', justifyContent: 'center' }}
        >
          <Icon name="cog-outline" size={28} tone="text2" />
        </Pressable>
      </View>
      <RiderLicence rolling={rolling} />
      <ThemeSwatches />
      <Text tone="text2">Only against your own rides — never against anyone else.</Text>
      <Segmented
        options={[
          { value: '4w', label: '4 weeks' },
          { value: '3m', label: '3 months' },
          { value: 'all', label: '12 months' },
        ]}
        value={range}
        onChange={setRange}
        testID="progress-range"
      />

      <Card title="Totals">
        {stats ? (
          <Grid>
            {[
              <View key="n">
                <Text variant="label" tone="text2">
                  Rides
                </Text>
                <Text variant="title" numeric>
                  {stats.rideCount}
                </Text>
              </View>,
              <ConfidenceValue key="d" label="Distance" display={displayMeasured('Distance', stats.distanceM, (v) => formatDistance(v, units))} />,
              <View key="t">
                <Text variant="label" tone="text2">
                  Moving time
                </Text>
                <Text variant="title" numeric>
                  {formatDurationWords(stats.movingTimeS)}
                </Text>
              </View>,
              <View key="c">
                <Text variant="label" tone="text2">
                  Corners
                </Text>
                <Text variant="title" numeric>
                  {formatNumber(stats.cornerCount)}
                </Text>
              </View>,
            ]}
          </Grid>
        ) : null}
        {stats && stats.ridesWithUnknownDistance > 0 ? (
          <Text variant="caption" tone="text3">
            {stats.ridesWithUnknownDistance} ride(s) without GPS distance are not included in the distance.
          </Text>
        ) : null}
      </Card>

      <Card title={b.bucket === 'week' ? 'Per week' : 'Per month'}>
        <Segmented
          options={[
            { value: 'distance', label: units === 'metric' ? 'km' : 'mi' },
            { value: 'time', label: 'Hours' },
            { value: 'corners', label: 'Corners' },
          ]}
          value={metric}
          onChange={setMetric}
        />
        <WeeklyBars values={values} labels={labels} format={fmt} testID="progress-bars" />
      </Card>

      <Card title="Style trend">
        <Segmented
          options={[
            { value: 'overallSmoothness', label: 'Overall' },
            { value: 'brakingSmoothness', label: 'Braking' },
            { value: 'corneringSmoothness', label: 'Corners' },
            { value: 'cornerConsistency', label: 'Consistency' },
          ]}
          value={trait}
          onChange={setTrait}
        />
        <Text variant="label" tone="text2">
          {TRAIT_LABELS[trait]} per ride{history.length > 0 ? ` · ${history.length} rides` : ''}
        </Text>
        <TraitTrend points={traitPoints(history, trait)} />
      </Card>

      <Card title="Your last 30 days">
        {rolling ? (
          <>
            <Text variant="headline" tone={rt.formed ? 'accent' : 'text'}>
              {rt.title}
            </Text>
            {TRAIT_KEYS.map((k) => {
              const t = rolling.traits[k];
              return (
                <View key={k} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text tone="text2">{TRAIT_LABELS[k]}</Text>
                  <Text weight="600" tone={atLeast(t.confidence, 'medium') ? 'text' : 'text3'}>
                    {t.band ? BAND_LABELS[t.band] : '—'} {t.score != null ? `· ${t.score}` : ''}
                  </Text>
                </View>
              );
            })}
            <ProgressDeltas rolling={rolling} />
          </>
        ) : (
          <Text tone="text2">Your rolling style profile appears after your first ride.</Text>
        )}
      </Card>

      <Card title="Personal records">
        {allTime && allTime.rideCount > 0 ? (
          <>
            <ListRow
              title="Longest ride"
              value={allTime.longestRide ? formatDurationWords(allTime.longestRide.movingTimeS) : '—'}
              icon="timer-outline"
              {...(allTime.longestRide ? { onPress: () => router.push({ pathname: '/ride/[rideId]', params: { rideId: allTime.longestRide?.rideId ?? '' } }) } : {})}
            />
            <ListRow title="Most lean, left" subtitle="Effective lean, reliable rides only" value={formatLeanMagnitude(allTime.maxLeanLeftRad.value)} icon="arrow-left-bold" />
            <ListRow title="Most lean, right" subtitle="Effective lean, reliable rides only" value={formatLeanMagnitude(allTime.maxLeanRightRad.value)} icon="arrow-right-bold" />
            <ListRow title="All-time distance" value={`${formatDistance(allTime.distanceM.value, units).value} ${formatDistance(allTime.distanceM.value, units).unit}`} icon="map-marker-distance" />
          </>
        ) : (
          <Text tone="text2">Records appear after your first ride.</Text>
        )}
      </Card>
    </Screen>
  );
}
