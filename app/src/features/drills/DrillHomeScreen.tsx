import type { DrillPhonePosition } from '@ride-engine';
import { useQuery } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { useBikes, useSettings } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Banner, EmptyState, ListRow, Segmented, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { isRecordingState, useLiveStore } from '@/engine/liveStore';
import { formatSpeed } from '@/format/units';
import { useServices } from '@/services/ServicesProvider';

import { DRILL_TARGETS_KMH, POSITION_LABEL, SAFETY_POINTS, sessionStats, toG, type DrillTargetKmh } from './drillLogic';
import { drillKeys, useDrill, useDrillSessions } from './hooks';

const POSITIONS: DrillPhonePosition[] = ['TROUSER_POCKET', 'JACKET_POCKET', 'BAG', 'MOUNTED'];
const SHORT_POSITION: Record<DrillPhonePosition, string> = { TROUSER_POCKET: 'Trouser', JACKET_POCKET: 'Jacket', BAG: 'Bag', MOUNTED: 'Mounted' };

function defaultPosition(p: string | undefined): DrillPhonePosition {
  if (p === 'MOUNTED') return 'MOUNTED';
  if (p === 'BAG') return 'BAG';
  return 'TROUSER_POCKET';
}

/** Rider → Practice → Braking drill (feature A5): safety first, then setup, then the rider's own earlier sessions. */
export default function DrillHomeScreen() {
  const router = useRouter();
  const { flags } = useServices();
  const settings = useSettings().data;
  const units = settings?.units ?? 'metric';
  const bikes = useBikes().data ?? [];
  const bike = bikes.find((b) => b.isDefault) ?? null;
  const { service, invalidateSessions } = useDrill();
  const sessions = useDrillSessions().data ?? [];
  const engineState = useLiveStore((s) => s.engineState);
  const [target, setTarget] = useState<DrillTargetKmh>(20);
  const [position, setPosition] = useState<DrillPhonePosition | null>(null);
  const [safe, setSafe] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pos = position ?? defaultPosition(settings?.defaultPlacement);

  // A drill stopped elsewhere (live screen, app closed) is measured when this screen opens.
  const pending = useQuery({
    queryKey: drillKeys.pending,
    queryFn: async () => {
      const r = await service.resumePending();
      if (r?.outcome) invalidateSessions();
      return r ?? null;
    },
  });

  if (!flags.isOn('braking_drills')) {
    return (
      <Screen header>
        <EmptyState icon="flag-variant" title="Braking drills are off" body="Switch them on in Settings → Feature flags." />
      </Screen>
    );
  }

  const otherRide = isRecordingState(engineState) && !pending.data?.recording;
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await service.start({ bikeId: bike?.id ?? null, targetKmh: target, position: pos });
      router.replace('/drills/braking');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen header testID="drill-home">
      <Stack.Screen options={{ title: 'Braking practice' }} />
      <Text variant="tag" tone="accent">
        Practice
      </Text>
      <Text variant="title" accessibilityRole="header">
        Braking drill
      </Text>
      <Text variant="body" tone="text2">
        Guided straight-line stops. The phone measures how firmly and how smoothly you stop, and compares only with your own earlier stops.
      </Text>

      {pending.data?.recording ? (
        <Banner
          tone="info"
          title="A drill is running"
          action={<Button label="Back to the drill" kind="secondary" onPress={() => router.replace('/drills/braking')} testID="drill-back" />}
        />
      ) : null}
      {pending.data?.outcome?.kind === 'saved' ? (
        <Banner tone="ok" title="Your last drill was measured" body="It was stopped outside this screen; the stops are measured now." />
      ) : null}
      {pending.data?.outcome?.kind === 'discarded_over_cap' ? (
        <Banner tone="warn" title="Last drill discarded" body="The bike went above 40 km/h during that session, so nothing from it was kept." />
      ) : null}

      <Card title="Safety first" testID="drill-safety">
        {SAFETY_POINTS.map((p) => (
          <View key={p} style={{ flexDirection: 'row', gap: space.xs }}>
            <Text variant="body" tone="accent">
              •
            </Text>
            <Text variant="body" style={{ flex: 1 }}>
              {p}
            </Text>
          </View>
        ))}
        <SwitchRow
          title="I am in an empty, safe place with full gear"
          subtitle="Not on a public road, not in traffic"
          value={safe}
          onChange={setSafe}
          testID="drill-safe"
        />
      </Card>

      <Card title="Brake from">
        <Segmented
          options={DRILL_TARGETS_KMH.map((k) => ({ value: String(k), label: `${formatSpeed(k / 3.6, units).value} ${formatSpeed(k / 3.6, units).unit}` }))}
          value={String(target)}
          onChange={(v) => setTarget(Number(v) as DrillTargetKmh)}
          testID="drill-target"
        />
        <Text variant="label" tone="text2">
          Start at 20 and move up only when the stop feels easy. The drill stops (and keeps nothing) above 40 km/h.
        </Text>
      </Card>

      <Card title="Where is the phone?">
        <Segmented
          options={POSITIONS.map((p) => ({ value: p, label: SHORT_POSITION[p] }))}
          value={pos}
          onChange={setPosition}
          testID="drill-position"
        />
        <Text variant="label" tone="text2">
          {POSITION_LABEL[pos]}.{' '}
          {pos === 'JACKET_POCKET' || pos === 'BAG'
            ? 'Deceleration and distance are measured; the brake build-up timing is not shown here (the phone moves too much on its own).'
            : 'Deceleration, distance and the brake build-up time are measured.'}
        </Text>
        <Text variant="label" tone="text3">
          Bike: {bike ? bikeLabel(bike) : 'none chosen'}
        </Text>
      </Card>

      {otherRide ? <Banner tone="warn" title="A ride is being recorded" body="Finish that ride before you start a drill." /> : null}
      {error ? <Banner tone="danger" title="The drill could not start" body={error} /> : null}
      <Button
        label="Start drill"
        icon="play"
        size="large"
        disabled={!safe || otherRide || pending.data?.recording === true}
        busy={busy}
        onPress={() => void start()}
        testID="drill-start"
      />

      <Card title="Your earlier sessions">
        {sessions.length === 0 ? (
          <Text variant="body" tone="text2">
            No drill yet. Your sessions appear here, newest first.
          </Text>
        ) : (
          sessions.slice(0, 20).map((s) => {
            const st = sessionStats(s.result);
            const when = new Date(s.createdAt).toLocaleDateString();
            const sub = st.meanDecelMps2 != null ? `${st.reps} stops · average ${toG(st.meanDecelMps2).toFixed(2)} g` : `${s.result.reps.length} stops`;
            return (
              <ListRow
                key={s.id}
                title={`${when} · from ${formatSpeed(s.targetKmh / 3.6, units).value} ${formatSpeed(s.targetKmh / 3.6, units).unit}`}
                subtitle={sub}
                icon="car-brake-alert"
                onPress={() => router.push({ pathname: '/drills/[sessionId]', params: { sessionId: s.id } })}
                testID={`drill-session-${s.id}`}
              />
            );
          })
        )}
      </Card>
    </Screen>
  );
}
