import { useLocalSearchParams } from 'expo-router';
import { useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { routePoints } from '@/analysis/route';
import { useCorners, useRide } from '@/data/hooks';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import { RouteView, mapsEnabled } from '@/features/route/RouteView';

/** Full-screen route with corner apex markers (blue = left, violet = right; bigger = more lean). */
export default function RouteMapScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const ride = useRide(rideId).data;
  const corners = useCorners(rideId).data;
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  if (!ride) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;
  const points = routePoints(ride.summary, ride.extras);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.sm, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
      <RouteView points={points} {...(corners ? { corners } : {})} height={Math.round(height * 0.72)} interactive />
      <Text variant="label" tone="text2">
        Dots mark corner apexes: blue = left, violet = right; larger = more lean.
        {mapsEnabled() ? '' : ' This build has no map key, so the route is drawn without map tiles.'}
      </Text>
    </View>
  );
}
