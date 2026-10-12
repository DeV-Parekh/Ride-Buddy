import Constants from 'expo-constants';
import type { ComponentType } from 'react';
import { View } from 'react-native';

import { Icon } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { radius, space } from '@/design/tokens';
import type { Corner, LatLon } from '@/engine/types';

import { RouteSketch } from './RouteSketch';

export function mapsEnabled(): boolean {
  return (Constants.expoConfig?.extra as { mapsEnabled?: unknown } | undefined)?.mapsEnabled === true;
}

type MapProps = { points: readonly LatLon[]; corners?: readonly Corner[] | undefined; height: number; interactive: boolean };

// Resolved once at module load: react-native-maps is never loaded in key-less builds (research P8), where mounting
// MapView would crash the Maps SDK.
const GoogleMap: ComponentType<MapProps> | null = mapsEnabled()
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('./GoogleRouteMap') as { default: ComponentType<MapProps> }).default
  : null;

/** Route on a Google map when the build has a key; otherwise a drawn path with an honest caption (plan §2.6). */
export function RouteView({ points, corners, height = 220, interactive = false, drawIn = false }: { points: readonly LatLon[]; corners?: readonly Corner[]; height?: number; interactive?: boolean; drawIn?: boolean }) {
  const { colors } = useTheme();
  const frame = { borderRadius: radius.md, overflow: 'hidden' as const, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border };
  if (points.length < 2) {
    return (
      <View style={[frame, { height: Math.min(height, 140), alignItems: 'center', justifyContent: 'center', gap: space.xs }]} testID="route-none">
        <Icon name="map-marker-off" tone="text3" size={32} />
        <Text tone="text2">No GPS route recorded</Text>
      </View>
    );
  }
  if (GoogleMap) {
    return (
      <View style={frame} testID="route-map">
        <GoogleMap points={points} corners={corners} height={height} interactive={interactive} />
      </View>
    );
  }
  return (
    <View style={frame} testID="route-sketch">
      <RouteSketch points={points} height={height} {...(corners ? { corners } : {})} drawIn={drawIn} />
      <Text variant="caption" tone="text3" style={{ position: 'absolute', bottom: 6, left: 10 }}>
        Map preview unavailable in this build
      </Text>
    </View>
  );
}
