import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { sameRoadView, type CornerMatchView, type MetricView, type RunView } from '@/analysis/sameRoad';
import { useFlag, useRide, useSameRoad, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { ConfidenceBadge } from '@/design/components/ConfidenceValue';
import { Divider, EmptyState } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { InlineMeasured } from '@/features/summary/RideFeatureCards';

/**
 * A3 "Same road, your earlier runs" (CONTRACTS §5.6, features.md §5). Earlier runs newest first by date; corners in
 * this ride's order; a change only where core flagged one. No times, no rankings, never "fastest".
 */
export default function SameRoadScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const on = useFlag('matched_runs');
  const ride = useRide(rideId).data;
  const units = useSettings().data?.units ?? 'metric';
  const enabled = on && ride != null && !ride.isSelfTest;
  const q = useSameRoad(rideId, enabled);
  const router = useRouter();

  if (!on) {
    return (
      <Screen header testID="same-road">
        <Stack.Screen options={{ title: 'Same road' }} />
        <EmptyState
          icon="road-variant"
          title="Same-road comparison is off"
          body="Turn on “Same road, your earlier runs” in Settings → Feature flags to compare corners with your own earlier rides."
          action={<Button label="Open feature flags" onPress={() => router.push('/settings/flags')} />}
        />
      </Screen>
    );
  }
  if (!ride || q.isPending) {
    return (
      <Screen header testID="same-road">
        <Stack.Screen options={{ title: 'Same road' }} />
        <ActivityIndicator />
      </Screen>
    );
  }
  const view = sameRoadView(q.data ?? null, ride.summary.timezone, units);
  return (
    <Screen header testID="same-road">
      <Stack.Screen options={{ title: 'Same road' }} />
      <Text variant="title">{view.headline ?? 'No earlier rides on this road yet'}</Text>
      <Text tone="text2">
        Your own earlier runs of the same road in the same direction, newest first. A change is shown only when it is larger than the
        measurement ± on both runs. No times, and never against other riders.
      </Text>
      {q.isError ? <Text tone="text2">The comparison wasn’t available this time. Open the ride again to retry.</Text> : null}
      {view.runs.map((run) => (
        <RunCard key={run.key} run={run} />
      ))}
    </Screen>
  );
}

function RunCard({ run }: { run: RunView }) {
  return (
    <Card title={run.title} testID={`same-road-run-${run.previousRideId}`}>
      <Text variant="label" tone="text2">
        {run.matchedText}
      </Text>
      <Text tone="text2">{run.summaryText}</Text>
      {run.corners.map((c) => (
        <CornerRow key={c.key} c={c} />
      ))}
    </Card>
  );
}

function CornerRow({ c }: { c: CornerMatchView }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: space.xs }} testID={`same-road-corner-${c.cornerIndex}`}>
      <Divider />
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm }}>
        <Text weight="700">{c.title}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs }}>
          {c.changed ? <Chip label="changed" tone="accent" /> : null}
          <ConfidenceBadge confidence={c.confidence} />
        </View>
      </View>
      {c.flagged.map((m) => (
        <FlaggedLine key={m.key} m={m} />
      ))}
      <Text variant="label" tone={c.braking.changed ? 'text' : 'text2'}>
        {c.braking.text}
      </Text>
      {c.flagged.length === 0 && !c.braking.changed ? (
        <Text variant="label" tone="text2">
          No clear change on this corner{c.cantCompareCount > 0 ? ` (${c.cantCompareCount} value${c.cantCompareCount === 1 ? '' : 's'} can’t be compared)` : ''}.
        </Text>
      ) : null}
      <Button label={open ? 'Hide details' : 'All values'} kind="ghost" onPress={() => setOpen(!open)} testID={`same-road-details-${c.cornerIndex}`} />
      {open ? (
        <View style={{ gap: space.xs }}>
          {c.all.map((m) => (
            <MetricLine key={m.key} m={m} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function FlaggedLine({ m }: { m: MetricView }) {
  return (
    <Text testID={`flag-${m.key}`}>
      {m.label}: <Text weight="700">{m.word}</Text> {m.deltaText ?? ''}
    </Text>
  );
}

function MetricLine({ m }: { m: MetricView }) {
  return (
    <View style={{ gap: 2 }} testID={`metric-${m.key}`}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
        <Text variant="label" tone="text2">
          {m.label}
        </Text>
        <Text variant="label" weight="700" tone={m.status === 'cant_compare' ? 'text3' : 'text'}>
          {m.word}
          {m.deltaText ? ` ${m.deltaText}` : ''}
        </Text>
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
        <Text variant="caption" tone="text3">
          this ride
        </Text>
        <InlineMeasured d={m.current} showSd={false} />
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
        <Text variant="caption" tone="text3">
          earlier run
        </Text>
        <InlineMeasured d={m.previous} showSd={false} />
      </View>
      {m.reason && m.status === 'cant_compare' ? (
        <Text variant="caption" tone="text3">
          {m.reason}
        </Text>
      ) : null}
    </View>
  );
}
