import { useLocalSearchParams, useRouter } from 'expo-router';
import { ActivityIndicator } from 'react-native';

import { useCorners, useRide, useRideProfile } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { EmptyState } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { CornerChart } from '@/features/charts/CornerChart';
import { EventsTimeline } from '@/features/charts/EventsTimeline';
import { LeanHistogram } from '@/features/charts/LeanHistogram';
import { useServices } from '@/services/ServicesProvider';

import { InsightsList } from './InsightsList';
import { FatigueCard, StyleCard } from './StyleCard';

/** Bike Riding Analysis (research §7.7): style card, lean usage, corners, braking & acceleration, fatigue, insights. */
export default function AnalysisScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const ride = useRide(rideId);
  const profile = useRideProfile(rideId);
  const corners = useCorners(rideId).data ?? [];
  const router = useRouter();
  const { flags } = useServices();

  if (ride.isLoading || profile.isLoading) {
    return (
      <Screen header>
        <ActivityIndicator />
      </Screen>
    );
  }
  if (!ride.data || !profile.data) {
    return (
      <Screen header>
        <EmptyState icon="chart-box-outline" title="No analysis" body="This ride has no style profile." />
      </Screen>
    );
  }
  const p = profile.data;
  const extras = ride.data.extras;
  return (
    <Screen header testID="analysis">
      <StyleCard profile={p} lean={ride.data.summary.lean} />
      <Card title="Corners" testID="analysis-corners">
        <CornerChart corners={corners} height={200} />
        {corners.length > 0 ? (
          <Button label={`All ${corners.length} corners`} kind="secondary" icon="format-list-bulleted" onPress={() => router.push({ pathname: '/ride/[rideId]/corners', params: { rideId } })} />
        ) : null}
      </Card>
      {extras ? (
        <Card title="Lean distribution">
          <LeanHistogram left={extras.leanHistogramLeftS} right={extras.leanHistogramRightS} binDeg={extras.leanHistogramBinDeg} />
        </Card>
      ) : null}
      {extras ? (
        <Card title="Braking & acceleration">
          <EventsTimeline braking={extras.brakingEvents} accel={extras.accelerationEvents} />
          {ride.data.summary.accel.hardBrakingEventCount > 0 ? (
            <Text tone="text2">
              {ride.data.summary.accel.hardBrakingEventCount} hard stop{ride.data.summary.accel.hardBrakingEventCount === 1 ? '' : 's'} (≥ 0.6 g). Leaving more space ahead
              makes them rarer.
            </Text>
          ) : null}
        </Card>
      ) : null}
      <FatigueCard profile={p} />
      {flags.isOn('style_insights') ? <InsightsList insights={p.insights} /> : null}
      <Text variant="caption" tone="text3">
        Scores describe how smooth and consistent your inputs were (jerk, lean rate, variation) — they do not depend on how fast you rode, and
        they are only ever compared with your own rides.
      </Text>
    </Screen>
  );
}
