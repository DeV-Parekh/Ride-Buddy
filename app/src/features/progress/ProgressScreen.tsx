import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';

import { BAND_LABELS, isEarlyEstimate, TRAIT_LABELS, styleTitle } from '@/analysis/style';
import { useRolling, useSettings, useStats, useTraitHistory, useTrends } from '@/data/hooks';
import type { RideProfileEntry } from '@/data/repositories/styleProfileRepository';
import { Card } from '@/design/components/Card';
import { ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Icon } from '@/design/components/Icon';
import { Grid, ListRow, Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space, touch } from '@/design/tokens';
import { TRAIT_KEYS, type MeasuredValue, type RidingStyleProfile, type TraitKey } from '@/engine/types';
import { atLeast, confidenceGlyph, displayMeasured } from '@/format/confidence';
import { formatDurationWords, formatShortDate } from '@/format/time';
import { formatDistance, formatLeanMagnitude, formatNumber } from '@/format/units';
import { TraitTrend, type TrendPoint } from '@/features/charts/TraitTrend';
import { WeeklyBars } from '@/features/charts/WeeklyBars';
import { rangeBounds, type Range } from '@/analysis/periods';
import { useServices } from '@/services/ServicesProvider';

import { RiderLicence, ThemeSwatches } from './RiderLicence';

type Metric = 'distance' | 'time' | 'corners';

/** Local midnight of today as a number: changes once a day, so query keys built from it stay stable (audit H1). */
function todayKey(): number {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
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
        // A change is only shown as progress when the current score itself is reliable (audit M8).
        const solid = atLeast(rolling.traits[k].confidence, 'medium') && !isEarlyEstimate(rolling.traits[k]);
        return (
          <View key={k} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text tone="text2">{TRAIT_LABELS[k]}</Text>
            {solid ? (
              <Text weight="700" tone={r >= 3 ? 'ok' : r <= -3 ? 'warn' : 'text'} numeric>
                {r > 0 ? `+${formatNumber(r)}` : formatNumber(r)} pts
              </Text>
            ) : (
              <Text tone="text3">too early to compare</Text>
            )}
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
  const { flags } = useServices();
  const units = useSettings().data?.units ?? 'metric';
  const [range, setRange] = useState<Range>('4w');
  const [metric, setMetric] = useState<Metric>('distance');
  const [trait, setTrait] = useState<TraitKey>('overallSmoothness');
  const today = todayKey();
  const b = useMemo(() => rangeBounds(range, new Date(today)), [range, today]);
  const stats = useStats({ from: b.from, to: b.to }).data;
  const allTime = useStats({}).data;
  const trends = useTrends({ from: b.from, to: b.to }, b.bucket).data ?? [];
  const history = useTraitHistory({ from: b.from, to: b.to }).data ?? [];
  const rolling = useRolling('ROLLING_30D').data;

  const values = trends.map((t) => (metric === 'distance' ? (t.distanceM.value ?? 0) / 1000 : metric === 'time' ? t.movingTimeS / 3600 : t.cornerCount));
  const rideCounts = trends.map((t) => t.rideCount);
  const labels = trends.map((t) => formatShortDate(`${t.start}T12:00:00.000Z`, 'UTC'));
  const maxV = Math.max(0, ...values);
  const fmt = (v: number) =>
    metric === 'distance' ? formatNumber(units === 'metric' ? v : v / 1.609344, maxV < 10 ? 1 : 0) : metric === 'time' ? `${v.toFixed(1)} h` : formatNumber(Math.round(v), 0);
  const unknownDistRides = trends.reduce((a, t) => a + t.ridesWithUnknownDistance, 0);
  const roughDist = trends.some((t) => t.distanceM.confidence === 'low');
  const allDist = allTime ? displayMeasured('All-time distance', allTime.distanceM, (v) => formatDistance(v, units), { nullReason: 'no GPS distance yet' }) : null;
  const farthest = allTime?.longestByDistance ? displayMeasured('Longest ride', allTime.longestByDistance.distanceM, (v) => formatDistance(v, units)) : null;
  const leanFmt = (v: number) => ({ value: formatLeanMagnitude(v), unit: '' });
  const leanL = allTime ? displayMeasured('Most lean, left', allTime.maxLeanLeftRad, leanFmt, { nullReason: 'no reliable corners yet' }) : null;
  const leanR = allTime ? displayMeasured('Most lean, right', allTime.maxLeanRightRad, leanFmt, { nullReason: 'no reliable corners yet' }) : null;
  // "Effective lean · ≈41° bike lean · from 3 reliable rides": the record ride's own bike lean when it has one (v1.8).
  const leanSub = (bike: MeasuredValue | undefined) => {
    const b = bike ? displayMeasured('Bike lean', bike, leanFmt) : null;
    const n = allTime?.leanRecordBasisRideCount ?? 0;
    return ['Effective lean', b?.confidence ? `${b.text} bike lean` : null, `from ${n} reliable ride${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  };
  const openRide = (id: string | null | undefined) => (id ? { onPress: () => router.push({ pathname: '/ride/[rideId]', params: { rideId: id } }) } : {});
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
      {flags.isOn('garage_reminders') ? (
        <Card onPress={() => router.push('/garage/documents')} accessibilityLabel="Documents and reminders" testID="rider-documents">
          <ListRow title="Documents & reminders" subtitle="Licence, insurance, PUC and RC expiry dates" icon="file-document-outline" />
        </Card>
      ) : null}
      {flags.isOn('braking_drills') ? (
        <Card onPress={() => router.push('/drills')} accessibilityLabel="Practice: braking drill" testID="rider-drills">
          <ListRow title="Practice: braking drill" subtitle="Guided stops in an empty, safe place; vs your own earlier stops" icon="car-brake-alert" />
        </Card>
      ) : null}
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
        <WeeklyBars values={values} labels={labels} format={fmt} rideCounts={rideCounts} testID="progress-bars" />
        {metric === 'distance' && unknownDistRides > 0 ? (
          <Text variant="caption" tone="text3">
            {unknownDistRides} ride{unknownDistRides === 1 ? '' : 's'} without GPS distance not included.
          </Text>
        ) : null}
        {metric === 'distance' && roughDist ? (
          <Text variant="caption" tone="text3">
            Some bars include rough GPS distances.
          </Text>
        ) : null}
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
              const solid = atLeast(t.confidence, 'medium') && !isEarlyEstimate(t);
              return (
                <View key={k} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
                  <Text tone="text2">{TRAIT_LABELS[k]}</Text>
                  {/* Never colour alone: a glyph and words mark anything below medium confidence (audit M9). */}
                  <Text weight="600" tone={solid ? 'text' : 'text3'}>
                    {t.band ? BAND_LABELS[t.band] : '—'}
                    {t.score != null ? ` · ${t.confidence === 'medium' ? '≈' : ''}${t.score}` : ''}
                    {t.score != null && !solid ? ` ${confidenceGlyph(t.confidence)} early estimate` : ''}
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
            <ListRow
              title="Farthest ride"
              subtitle={farthest ? (farthest.chip ?? undefined) : 'No ride with a reliable GPS distance yet'}
              value={farthest ? `${farthest.text} ${farthest.unit}` : '—'}
              icon="map-marker-distance"
              {...openRide(allTime.longestByDistance?.rideId)}
            />
            <ListRow
              title="Most lean, left"
              subtitle={leanL?.confidence ? leanSub(allTime.recordBikeLean.left) : (leanL?.chip ?? undefined)}
              value={leanL?.text ?? '—'}
              icon="arrow-left-bold"
              {...openRide(allTime.leanRecordRideIds.left)}
            />
            <ListRow
              title="Most lean, right"
              subtitle={leanR?.confidence ? leanSub(allTime.recordBikeLean.right) : (leanR?.chip ?? undefined)}
              value={leanR?.text ?? '—'}
              icon="arrow-right-bold"
              {...openRide(allTime.leanRecordRideIds.right)}
            />
            <ListRow
              title="All-time distance"
              subtitle={
                [allDist?.chip, allTime.ridesWithUnknownDistance > 0 ? `${allTime.ridesWithUnknownDistance} ride${allTime.ridesWithUnknownDistance === 1 ? '' : 's'} without GPS not included` : null]
                  .filter(Boolean)
                  .join(' · ') || undefined
              }
              value={allDist ? (allDist.confidence ? `${allDist.text} ${allDist.unit}` : '—') : '—'}
              icon="map-marker-path"
            />
          </>
        ) : (
          <Text tone="text2">Records appear after your first ride.</Text>
        )}
      </Card>
    </Screen>
  );
}
