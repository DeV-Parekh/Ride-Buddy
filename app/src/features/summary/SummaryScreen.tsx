import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';

import { dataQualityView, rideLeanView, PLACEMENT_LABELS } from '@/analysis/dataQuality';
import { rideTitle } from '@/analysis/rideTitle';
import { routePoints } from '@/analysis/route';
import { styleTitle } from '@/analysis/style';
import { useBike, useBikes, useCorners, useRide, useRideProfile, useSettings } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import type { RideRecord } from '@/data/repositories/rideRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge, ConfidenceValue } from '@/design/components/ConfidenceValue';
import { HoldButton } from '@/design/components/HoldButton';
import { Icon } from '@/design/components/Icon';
import { Divider, EmptyState, Grid, ListRow, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { holdMs, space } from '@/design/tokens';
import { engineErrorCode } from '@/engine/types';
import { displayMeasured } from '@/format/confidence';
import { formatDurationWords, formatRideDateTime } from '@/format/time';
import { formatDistance, formatElevation, formatSdDistance, formatG, formatLeanMagnitude, formatSpeed, type Units } from '@/format/units';
import { TextField } from '@/features/bikes/BikePicker';
import { JournalCard } from '@/features/journal/JournalCard';
import { RouteView } from '@/features/route/RouteView';
import { useServices } from '@/services/ServicesProvider';

import { FLIP_AT, FlipIn, RevealFlag, RevealTitle } from './Reveal';
import { ClimbsCard, LightCard, SameRoadCard } from './RideFeatureCards';

/** Ride summary (research §7.6, plan §3.4): route, key stats with confidence, data quality, full table, actions. */
export default function SummaryScreen() {
  const { rideId, reveal } = useLocalSearchParams<{ rideId: string; reveal?: string }>();
  const revealing = reveal === '1';
  const ride = useRide(rideId);
  const corners = useCorners(rideId).data;
  const profile = useRideProfile(rideId).data;
  const settings = useSettings().data;
  const units = settings?.units ?? 'metric';
  const router = useRouter();
  const { colors } = useTheme();

  if (ride.isLoading) {
    return (
      <Screen header>
        <ActivityIndicator />
      </Screen>
    );
  }
  if (!ride.data) {
    return (
      <Screen header>
        <EmptyState icon="map-search-outline" title="Ride not found" body="It may have been deleted." action={<Button label="Go to history" onPress={() => router.replace('/history')} />} />
      </Screen>
    );
  }
  const r = ride.data;
  const s = r.summary;
  const points = routePoints(s, r.extras);
  const title = rideTitle({ title: r.title, startedAt: s.startedAt, timezone: s.timezone, distanceM: s.distanceM, isSelfTest: r.isSelfTest }, units);
  const st = styleTitle(profile);

  return (
    <Screen header testID="summary">
      <Stack.Screen options={{ title: 'Ride summary' }} />
      <RevealFlag enabled={revealing} />
      <Header ride={r} title={title} reveal={revealing} />
      <Pressable onPress={() => router.push({ pathname: '/ride/[rideId]/map', params: { rideId: r.id } })} accessibilityRole="button" accessibilityLabel="Open full-screen route">
        <RouteView points={points} {...(corners ? { corners } : {})} height={220} drawIn={revealing} />
      </Pressable>

      <FlipIn enabled={revealing} delayMs={FLIP_AT}>
      <Card onPress={() => router.push({ pathname: '/ride/[rideId]/analysis', params: { rideId: r.id } })} accessibilityLabel="Open Bike Riding Analysis" testID="summary-analysis-cta" tone="surface2" style={{ borderLeftWidth: 4, borderLeftColor: colors.accent }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
          <Icon name="account-cowboy-hat" tone="accent" size={32} />
          <View style={{ flex: 1 }}>
            <Text variant="tag" tone="accent">
              Your style · this ride
            </Text>
            <Text variant="headline" weight="700">
              {st.title}
            </Text>
            <Text variant="label" tone="text2">
              {st.formed ? 'Style card, corners, braking, smoothness and insights' : st.subtitle}
            </Text>
          </View>
          <Icon name="chevron-right" tone="text3" />
        </View>
      </Card>
      </FlipIn>

      <KeyStats ride={r} units={units} />
      <SameRoadCard ride={r} />
      <LightCard ride={r} units={units} />
      <ClimbsCard ride={r} units={units} />
      {r.isSelfTest ? null : <JournalCard rideId={r.id} />}
      <DataQualityCard ride={r} />
      <FullStats ride={r} units={units} />
      <RideActions ride={r} />
    </Screen>
  );
}

function Header({ ride, title, reveal }: { ride: RideRecord; title: string; reveal: boolean }) {
  const s = ride.summary;
  const bike = useBike(ride.bikeId).data;
  return (
    <View style={{ gap: 2 }}>
      <RevealTitle title={title} enabled={reveal} />
      <Text tone="text2">{formatRideDateTime(s.startedAt, s.timezone)}</Text>
      <Text variant="label" tone="text2">
        {bike ? bikeLabel(bike) : 'No bike'} · {PLACEMENT_LABELS[s.placement.dominant]}
        {ride.isSelfTest ? ' · battery self-check' : ''}
      </Text>
    </View>
  );
}

function KeyStats({ ride, units }: { ride: RideRecord; units: Units }) {
  const s = ride.summary;
  const noGps = s.dataQuality.notes.includes('NO_GNSS') ? 'no GPS fix' : 'not enough data';
  const lean = rideLeanView(s.lean);
  const leanFmt = (v: number) => ({ value: formatLeanMagnitude(v), unit: '' });
  return (
    <Card title="Key stats">
      <Grid>
        {[
          <ConfidenceValue key="d" label="Distance" display={displayMeasured('Distance', s.distanceM, (v) => formatDistance(v, units), { nullReason: noGps, formatSd: (sd) => formatSdDistance(sd, units) })} showSd testID="stat-distance" />,
          <View key="m">
            <Text variant="label" tone="text2">
              Moving time
            </Text>
            <Text variant="title" numeric>
              {formatDurationWords(s.durations.movingTimeS)}
            </Text>
            <Text variant="caption" tone="text3">
              of {formatDurationWords(s.durations.elapsedS)} elapsed
            </Text>
          </View>,
          <View key="c">
            <Text variant="label" tone="text2">
              Corners
            </Text>
            <Text variant="title" numeric>
              {s.corners.count}
            </Text>
            <Text variant="caption" tone="text3">
              {s.corners.leftCount} left · {s.corners.rightCount} right
            </Text>
          </View>,
          <ConfidenceValue key="e" label="Elevation gain" display={displayMeasured('Elevation gain', s.elevation.gainM, (v) => formatElevation(v, units), { nullReason: noGps })} />,
          <ConfidenceValue key="l" label="Max lean left" display={displayMeasured(`Max ${lean.noun} left`, lean.maxLeftRad, leanFmt, { nullReason: 'no corners' })} showSd={lean.bike} testID="stat-lean-left" />,
          <ConfidenceValue key="r" label="Max lean right" display={displayMeasured(`Max ${lean.noun} right`, lean.maxRightRad, leanFmt, { nullReason: 'no corners' })} showSd={lean.bike} testID="stat-lean-right" />,
        ]}
      </Grid>
      <Text variant="caption" tone="text3">
        {lean.caption}
      </Text>
      <Divider />
      <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center' }}>
        <Icon name="car-brake-alert" tone="text2" />
        <Text style={{ flex: 1 }}>
          {s.accel.brakingEventCount} braking events
          {s.accel.hardBrakingEventCount > 0
            ? ` · ${s.accel.hardBrakingEventCount} hard stop${s.accel.hardBrakingEventCount === 1 ? '' : 's'} — anticipate earlier?`
            : ' · no hard stops'}
        </Text>
      </View>
    </Card>
  );
}

function DataQualityCard({ ride }: { ride: RideRecord }) {
  const s = ride.summary;
  const dq = dataQualityView(s);
  return (
    <Card title="Data quality" right={<ConfidenceBadge confidence={s.dataQuality.overallConfidence} />} testID="data-quality">
      {dq.rows.map((r) => (
        <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
          <Text tone="text2">{r.label}</Text>
          <Text weight="600" tone={r.tone === 'warn' ? 'warn' : 'text'} numeric>
            {r.value}
          </Text>
        </View>
      ))}
      {dq.sentences.length > 0 ? <Divider /> : null}
      {dq.sentences.map((t) => (
        <Text key={t} variant="label" tone="text2">
          • {t}
        </Text>
      ))}
      <Text variant="caption" tone="text3">
        Every value shows how sure Ride Buddy is: ● high, ◐ medium (≈), ○ rough estimate.
      </Text>
    </Card>
  );
}

function FullStats({ ride, units }: { ride: RideRecord; units: Units }) {
  const [open, setOpen] = useState(false);
  const s = ride.summary;
  const speed = (v: number) => formatSpeed(v, units);
  const rows: { label: string; d: ReturnType<typeof displayMeasured> }[] = [
    { label: 'Max speed', d: displayMeasured('Max speed', s.speed.maxMps, speed) },
    { label: 'Average speed', d: displayMeasured('Average speed', s.speed.avgMps, speed) },
    { label: 'Moving average speed', d: displayMeasured('Moving average speed', s.speed.movingAvgMps, speed) },
    { label: 'Max braking', d: displayMeasured('Max braking', s.accel.maxBrakingMps2, formatG) },
    { label: 'Max acceleration', d: displayMeasured('Max acceleration', s.accel.maxAccelMps2, formatG) },
    { label: 'Max cornering force', d: displayMeasured('Max cornering force', s.accel.maxLatAccelMps2, formatG) },
    { label: 'Elevation loss', d: displayMeasured('Elevation loss', s.elevation.lossM, (v) => formatElevation(v, units)) },
  ];
  return (
    <Card title="All stats" right={<Button label={open ? 'Hide' : 'Show'} kind="ghost" onPress={() => setOpen(!open)} testID="full-stats-toggle" />}>
      {open ? (
        <View style={{ gap: space.xs }} testID="full-stats">
          {rows.map((r) => (
            <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between' }} accessible accessibilityLabel={r.d.a11y}>
              <Text tone="text2">{r.label}</Text>
              <Text tone={r.d.muted ? 'text3' : 'text'} numeric>
                {r.d.text} {r.d.text === '—' ? '' : r.d.unit}
                {r.d.chip ? ` (${r.d.chip})` : ''}
              </Text>
            </View>
          ))}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text tone="text2">Stopped time</Text>
            <Text numeric>{formatDurationWords(s.durations.stoppedTimeS)}</Text>
          </View>
          {s.durations.userPausedS > 0 ? (
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text tone="text2">Paused by you</Text>
              <Text numeric>{formatDurationWords(s.durations.userPausedS)}</Text>
            </View>
          ) : null}
          <Text variant="caption" tone="text3">
            Engine {s.device.engineVersion} · core {s.device.coreVersion} · {s.rawSegments.count} raw file{s.rawSegments.count === 1 ? '' : 's'}
          </Text>
        </View>
      ) : (
        <Text variant="label" tone="text2">
          Speeds, g-forces and timings.
        </Text>
      )}
    </Card>
  );
}

function RideActions({ ride }: { ride: RideRecord }) {
  const { rides, rideService, engine, photos } = useServices();
  const router = useRouter();
  const qc = useQueryClient();
  const bikes = useBikes().data ?? [];
  const [mode, setMode] = useState<null | 'rename' | 'bike' | 'export' | 'delete'>(null);
  const [name, setName] = useState(ride.title ?? '');
  const [notes, setNotes] = useState('');
  const [includeRaw, setIncludeRaw] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const act = async (
    fn: () => Promise<void>,
    ok: string | null | (() => string | null),
    opts: { progress?: string; failed?: (e: unknown) => string } = {},
  ) => {
    setBusy(true);
    setMessage(opts.progress ?? null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: qk.ride(ride.id) });
      await qc.invalidateQueries({ queryKey: qk.rides });
      setMessage(typeof ok === 'function' ? ok() : ok);
      setMode(null);
    } catch (e) {
      const code = engineErrorCode(e);
      setMessage(
        opts.failed
          ? opts.failed(e)
          : code === 'NOT_FOUND'
            ? 'The raw recording of this ride is no longer on the phone.'
            : `Failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setBusy(false);
    }
  };

  // One action: re-analyse with the new bike's tyres, then save result + bike together (engine.md §14).
  const changeBike = (bikeId: string | null, label: string) => {
    let changed = false;
    void act(
      async () => {
        changed = await rideService.changeBike(ride.id, bikeId);
      },
      () =>
        !changed
          ? null
          : bikeId === null
            ? 'Bike removed. Bike lean was recomputed without tyre data.'
            : `Bike changed to ${label}. Bike lean was recomputed for its tyres.`,
      {
        progress: bikeId === null ? 'Re-analysing this ride without a bike…' : `Re-analysing this ride for the ${label}…`,
        failed: (e) =>
          engineErrorCode(e) === 'NOT_FOUND'
            ? 'The raw recording of this ride is no longer on the phone, so bike lean cannot be recomputed for another bike. The bike was not changed.'
            : `Could not change the bike: ${e instanceof Error ? e.message : String(e)}. The ride is unchanged.`,
      },
    );
  };

  return (
    <Card title="Ride">
      {message ? <Text tone="text2">{message}</Text> : null}
      <ListRow title="Rename" icon="pencil" onPress={() => setMode(mode === 'rename' ? null : 'rename')} />
      {mode === 'rename' ? (
        <View style={{ gap: space.xs }}>
          <TextField label="Ride name" value={name} onChangeText={setName} maxLength={80} testID="rename-input" />
          <Button
            label="Save name"
            busy={busy}
            onPress={() => void act(() => rides.setTitle(ride.id, name), null)}
          />
        </View>
      ) : null}
      <ListRow title="Change bike" icon="motorbike" onPress={() => setMode(mode === 'bike' ? null : 'bike')} />
      {mode === 'bike' ? (
        <View style={{ gap: space.xs }}>
          {[...bikes.map((b) => ({ id: b.id, label: bikeLabel(b) })), { id: null, label: 'No bike' }].map((b) => (
            <Button
              key={b.id ?? 'none'}
              label={b.label}
              kind={ride.bikeId === b.id ? 'primary' : 'secondary'}
              disabled={busy}
              onPress={() => changeBike(b.id, b.label)}
              testID={`change-bike-${b.id ?? 'none'}`}
            />
          ))}
        </View>
      ) : null}
      <ListRow
        title="Re-analyse"
        subtitle="Runs the ride’s raw data through the current analysis"
        icon="refresh"
        onPress={() => void act(() => rideService.reanalyze(ride.id), 'Ride re-analysed.')}
      />
      <ListRow title="Export debug recording" subtitle="Share raw data with the Ride Buddy developer" icon="share-variant" onPress={() => setMode(mode === 'export' ? null : 'export')} />
      {mode === 'export' ? (
        <View style={{ gap: space.xs }} testID="export-panel">
          <Text tone="warn">
            This file contains your precise route and times. Share it only with the Ride Buddy developer.
          </Text>
          <TextField label="Notes (trip meter start/end, placement, anything odd)" value={notes} onChangeText={setNotes} maxLength={2000} testID="export-notes" />
          <SwitchRow title="Include raw sensor files" subtitle="About 10 MB per hour of riding" value={includeRaw} onChange={setIncludeRaw} />
          <Button label="Export and share" icon="share" busy={busy} onPress={() => void act(async () => { await engine().exportDebugBundle(ride.id, { notes, includeRaw }); }, null)} testID="export-go" />
        </View>
      ) : null}
      <ListRow title="Delete ride" icon="delete-outline" danger onPress={() => setMode(mode === 'delete' ? null : 'delete')} testID="delete-ride" />
      {mode === 'delete' ? (
        <View style={{ gap: space.xs }}>
          <Text tone="warn">The ride, its analysis and its raw recording are deleted from this phone. This cannot be undone.</Text>
          <HoldButton
            label="Hold to delete"
            kind="danger"
            icon="delete"
            durationMs={holdMs.destructive}
            onComplete={() =>
              void act(async () => {
                await rideService.deleteRide(ride.id);
                // Journal rows cascade with the ride; its photo files are removed here (never on the recording path).
                try {
                  photos.removeRide(ride.id);
                } catch {
                  // orphaned files are purged on the next Journal visit
                }
                router.replace('/history');
              }, null)
            }
            testID="delete-confirm"
          />
        </View>
      ) : null}
    </Card>
  );
}
