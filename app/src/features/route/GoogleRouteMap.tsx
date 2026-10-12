import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';

import { cornerMarkers } from '@/analysis/route';
import { useTheme } from '@/design/theme';
import type { Corner, LatLon } from '@/engine/types';

import { DARK_MAP_STYLE } from './mapStyle';

/**
 * Google map of a route. Only ever required when the build has a Maps key (`extra.mapsEnabled`): mounting MapView
 * without the manifest key crashes the Maps SDK (plan D13).
 */
export default function GoogleRouteMap({ points, corners, height, interactive }: { points: readonly LatLon[]; corners?: readonly Corner[] | undefined; height: number; interactive: boolean }) {
  const { colors } = useTheme();
  const coords = points.map((p) => ({ latitude: p.lat, longitude: p.lon }));
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
  }
  const region = {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLon + maxLon) / 2,
    latitudeDelta: Math.max(0.005, (maxLat - minLat) * 1.3),
    longitudeDelta: Math.max(0.005, (maxLon - minLon) * 1.3),
  };
  const first = coords[0];
  const last = coords[coords.length - 1];
  return (
    <MapView
      provider={PROVIDER_GOOGLE}
      style={{ height, width: '100%' }}
      initialRegion={region}
      customMapStyle={DARK_MAP_STYLE}
      toolbarEnabled={false}
      scrollEnabled={interactive}
      zoomEnabled={interactive}
      rotateEnabled={false}
      pitchEnabled={false}
      liteMode={!interactive}
      accessibilityLabel="Route map"
    >
      <Polyline coordinates={coords} strokeColor={colors.accent} strokeWidth={4} />
      {first ? <Marker coordinate={first} title="Start" pinColor="green" /> : null}
      {last ? <Marker coordinate={last} title="Finish" pinColor="red" /> : null}
      {interactive && corners
        ? cornerMarkers(corners).map((m) => (
            <Marker
              key={m.index}
              coordinate={{ latitude: m.lat, longitude: m.lon }}
              title={`Corner ${m.index + 1} · ${m.direction === 'LEFT' ? 'left' : 'right'}`}
              description={m.leanDeg != null ? `Max lean ${m.leanConfidence === 'medium' ? '≈' : ''}${Math.round(m.leanDeg)}°${m.leanConfidence === 'low' ? ' (rough)' : ''}` : 'Lean not measured'}
              pinColor={m.direction === 'LEFT' ? colors.leanLeft : colors.leanRight}
            />
          ))
        : null}
    </MapView>
  );
}
