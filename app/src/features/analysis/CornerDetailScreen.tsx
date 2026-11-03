import { Stack, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, View } from 'react-native';

import { BRAKING_PATTERN_TEXT, cornerMaxLean, leanMethodLabel } from '@/analysis/dataQuality';
import { useCornerTrace, useCorners, useFlag, useRide, useSettings } from '@/data/hooks';
import type { CornerTraceLookup, RideRecord } from '@/data/repositories/rideRepository';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge, ConfidenceValue } from '@/design/components/ConfidenceValue';
import { EmptyState, Grid } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import type { Corner, CornerPoint, LatLon } from '@/engine/types';
import { displayMeasured } from '@/format/confidence';
import { formatClock } from '@/format/time';
import { formatG, formatLean, formatLeanMagnitude, formatRadius, formatSpeed, toDeg, type Units } from '@/format/units';
import { RouteSketch } from '@/features/route/RouteSketch';

import { CornerReplay } from './CornerReplay';

/** Why a corner has no replay, in plain words (never an empty chart). */
export function replayUnavailableText(lookup: CornerTraceLookup | undefined, ride: RideRecord | null | undefined): string | null {
  const notes = ride?.extras?.analysisNotes;
  if (notes?.includes('CORNER_TRACES_FAILED') === true) return 'The replay analysis wasn’t available for this ride, so there is no replay. The rest of the ride is unaffected.';
  if (!lookup || lookup.status === 'ok') return null;
  if (lookup.status === 'pruned') {
    return 'Replay no longer kept: only your newest 50 rides keep corner replays, to save space. Re-analyse the ride (Ride → Re-analyse) to bring it back.';
  }
  if (ride?.extras?.cornerTracesTruncated === true) return 'No replay for this corner: this long ride used up its replay budget before reaching it.';
  if (notes === undefined) return 'This ride was analysed before corner replay existed. Re-analyse it (Ride → Re-analyse) to add the replay.';
  return 'No replay was recorded for this corner.';
}

function ReplayCard({ rideId, c, ride, units }: { rideId: string; c: Corner; ride: RideRecord | null | undefined; units: Units }) {
  const on = useFlag('corner_replay');
  const failed = ride?.extras?.analysisNotes?.includes('CORNER_TRACES_FAILED') === true;
  const q = useCornerTrace(rideId, c.index, on && !failed);
  if (!on) return null;
  const why = replayUnavailableText(q.data, ride);
  return (
    <Card title="Replay" testID="corner-replay-card">
      {why ? (
        <Text tone="text2" testID="corner-replay-unavailable">
          {why}
        </Text>
      ) : q.data?.status === 'ok' && ride ? (
        <CornerReplay trace={q.data.trace} corner={c} units={units} leanMethod={ride.summary.lean.method} bikeLeanMethod={ride.summary.lean.bike?.method ?? null} />
      ) : (
        <ActivityIndicator />
      )}
    </Card>
  );
}

function PhaseColumn({ name, p, units }: { name: string; p: CornerPoint; units: Units }) {
  return (
    <View style={{ flex: 1, gap: space.xs }}>
      <Text variant="label" tone="text2" weight="700">
        {name.toUpperCase()}
      </Text>
      <ConfidenceValue label="Speed" variant="headline" display={displayMeasured(`${name} speed`, p.speedMps, (v) => formatSpeed(v, units))} />
      <ConfidenceValue
        label="Lean"
        variant="headline"
        display={displayMeasured(
          `${name} lean`,
          p.leanRad,
          (v) => {
            const l = formatLean(v);
            return { value: `${l.side ?? ''}${l.value}`, unit: '' };
          },
          { nullReason: 'too slow to measure', formatSd: (sd) => ({ value: formatLeanMagnitude(sd), unit: '' }) },
        )}
      />
      <Text variant="caption" tone="text3" numeric>
        at {formatClock(p.offsetS)}
      </Text>
    </View>
  );
}

/** Corner detail (research §7.8): entry/apex/exit, radius, braking pattern in plain words, smoothness. */
export default function CornerDetailScreen() {
  const { rideId, index } = useLocalSearchParams<{ rideId: string; index: string }>();
  const corners = useCorners(rideId).data;
  const ride = useRide(rideId).data;
  const units = useSettings().data?.units ?? 'metric';
  const c = corners?.find((x) => String(x.index) === index);
  if (!c) {
    return (
      <Screen header>
        <EmptyState icon="map-marker-question-outline" title="Corner not found" body="This ride has no corner with that number." />
      </Screen>
    );
  }
  const pts: LatLon[] = [c.entry, c.apex, c.exit].filter((p): p is CornerPoint & LatLon => p.lat != null && p.lon != null).map((p) => ({ lat: p.lat, lon: p.lon }));
  const local = ride?.extras?.route.filter((p) => pts.length > 0 && pts.some((q) => Math.abs(q.lat - p.lat) < 0.003 && Math.abs(q.lon - p.lon) < 0.003)) ?? [];
  const pattern = BRAKING_PATTERN_TEXT[c.braking.pattern];
  return (
    <Screen header testID="corner-detail">
      <Stack.Screen options={{ title: `Corner ${c.index + 1}` }} />
      <Text variant="display">
        {c.direction === 'LEFT' ? 'Left' : 'Right'} · {Math.round(Math.abs(toDeg(c.headingChangeRad)))}°
      </Text>
      <Text tone="text2">
        {formatRadius(c.lengthM, units).value} {formatRadius(c.lengthM, units).unit} long · {c.durationS.toFixed(1)} s · <ConfidenceBadge confidence={c.confidence} />
      </Text>
      {local.length >= 2 ? (
        <Card>
          <RouteSketch points={local} height={160} corners={[c]} />
        </Card>
      ) : null}
      <Card title="Through the corner">
        <View style={{ flexDirection: 'row', gap: space.sm }}>
          <PhaseColumn name="Entry" p={c.entry} units={units} />
          <PhaseColumn name="Apex" p={c.apex} units={units} />
          <PhaseColumn name="Exit" p={c.exit} units={units} />
        </View>
        <Text variant="caption" tone="text3">
          Lean here is the {leanMethodLabel(ride?.summary.lean.method ?? 'KINEMATIC')}
          {cornerMaxLean(c).bike ? '; max lean below is the bike lean.' : '.'}
        </Text>
      </Card>
      <Card title="Shape">
        <Grid>
          {[
            <ConfidenceValue key="r" label="Tightest radius" display={displayMeasured('Radius', c.apex.radiusM, (v) => formatRadius(v, units))} />,
            <ConfidenceValue
              key="l"
              label={cornerMaxLean(c).bike ? 'Max bike lean' : 'Max lean'}
              display={displayMeasured(cornerMaxLean(c).bike ? 'Max bike lean' : 'Max lean', cornerMaxLean(c).mv, (v) => ({ value: `${Math.round(toDeg(v))}°`, unit: '' }))}
              showSd={cornerMaxLean(c).bike}
            />,
            <ConfidenceValue key="x" label="Exit drive" display={displayMeasured('Exit acceleration', c.exitAccelMps2, formatG)} />,
            <View key="s">
              <Text variant="label" tone="text2">
                Smoothness
              </Text>
              <Text variant="title" numeric>
                {c.smoothness.score ?? '—'}
              </Text>
              <Text variant="caption" tone="text3">
                of 100
              </Text>
            </View>,
          ]}
        </Grid>
      </Card>
      <ReplayCard rideId={rideId} c={c} ride={ride} units={units} />
      <Card title={`Braking: ${pattern.label}`} testID="corner-braking">
        <Text tone="text2">{pattern.explain}</Text>
        {c.braking.pattern !== 'NONE' ? (
          <ConfidenceValue label="Strongest braking" variant="headline" display={displayMeasured('Strongest braking', c.braking.maxDecelMps2, formatG)} />
        ) : null}
      </Card>
    </Screen>
  );
}
