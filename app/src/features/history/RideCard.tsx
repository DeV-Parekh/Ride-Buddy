import { useRouter } from 'expo-router';
import { View } from 'react-native';

import { decodePolyline } from '@/analysis/polyline';
import { rideTitle } from '@/analysis/rideTitle';
import type { RideListItem } from '@/data/repositories/rideRepository';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge } from '@/design/components/ConfidenceValue';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { formatDurationWords, formatRideDateTime } from '@/format/time';
import { displayMeasured } from '@/format/confidence';
import { formatDistance, formatNumber, type Units } from '@/format/units';
import { RouteSketch } from '@/features/route/RouteSketch';

/** History / Home ride row: thumbnail (Skia, cheap), title, date, distance, moving time, corners, confidence. */
export function RideCard({ ride, units, styleTitle, testID }: { ride: RideListItem; units: Units; styleTitle?: string | null; testID?: string }) {
  const router = useRouter();
  const dm = displayMeasured('Distance', ride.distanceM, (v) => formatDistance(v, units));
  const points = ride.polyline ? decodePolyline(ride.polyline) : [];
  const title = rideTitle({ title: ride.title, startedAt: ride.startedAt, timezone: ride.timezone, distanceM: ride.distanceM, isSelfTest: ride.isSelfTest }, units);
  return (
    <Card
      onPress={() => router.push({ pathname: '/ride/[rideId]', params: { rideId: ride.id } })}
      accessibilityLabel={`${title}, ${formatRideDateTime(ride.startedAt, ride.timezone)}`}
      testID={testID ?? `ride-${ride.id}`}
    >
      <View style={{ flexDirection: 'row', gap: space.md }}>
        <View style={{ width: 84 }}>{points.length >= 2 ? <RouteSketch points={points} height={84} maxPoints={120} strokeWidth={2.5} /> : null}</View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text variant="headline" numberOfLines={1}>
            {title}
          </Text>
          <Text variant="label" tone="text2">
            {formatRideDateTime(ride.startedAt, ride.timezone)}
          </Text>
          <Text variant="body" numeric>
            <Text variant="body" tone={dm.muted ? 'text3' : 'text'} numeric>
              {dm.confidence === null ? 'No GPS distance' : `${dm.text} ${dm.unit}${dm.chip ? ' (rough)' : ''}`}
            </Text>
            {` · ${formatDurationWords(ride.movingTimeS)} · ${formatNumber(ride.cornerCount)} corner${ride.cornerCount === 1 ? '' : 's'}`}
          </Text>
          <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center', flexWrap: 'wrap' }}>
            <ConfidenceBadge confidence={ride.overallConfidence} />
            {styleTitle ? (
              <Text variant="label" tone="accent">
                {styleTitle}
              </Text>
            ) : null}
            {ride.serviceRestarts > 0 ? (
              <Text variant="label" tone="warn">
                interrupted ×{ride.serviceRestarts}
              </Text>
            ) : null}
          </View>
        </View>
      </View>
    </Card>
  );
}
