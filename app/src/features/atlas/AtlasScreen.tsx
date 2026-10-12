import { BlurMask, Canvas, Group, Path, Skia, type SkPath } from '@shopify/react-native-skia';
import { useEffect, useMemo, useState } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';
import { Easing, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { fogHexes, hexPath } from '@/analysis/atlas';
import { decodePolyline, downsample } from '@/analysis/polyline';
import { makeProjector } from '@/analysis/route';
import { useAtlasRoutes, useSettings, useStats } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { EmptyState } from '@/design/components/Layout';
import { MeasuredOdometer, Odometer } from '@/design/components/Odometer';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useReduceMotion } from '@/design/motion';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import type { LatLon } from '@/engine/types';
import { displayMeasured } from '@/format/confidence';
import { formatDistance, formatNumber } from '@/format/units';

const MAP_H = 380;
const HEX_R = 15;
const FOG_OPACITY = [0.45, 0.7, 0.9];

/** The roads you've ridden glowing through a hex fog; draws itself in when the tab opens. Decorative canvas. */
function AtlasCanvas({ routes }: { routes: LatLon[][] }) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const reduced = useReduceMotion();
  const end = useSharedValue(0);
  useEffect(() => {
    end.set(0);
    end.set(reduced ? 1 : withDelay(200, withTiming(1, { duration: 1600, easing: Easing.bezier(0.2, 0.8, 0.2, 1) })));
  }, [end, routes, reduced]);

  const drawn = useMemo(() => {
    if (width <= 0) return null;
    const all = routes.flat();
    const project = makeProjector(downsample(all, 4000), width, MAP_H, 36);
    if (!project) return null;
    const paths: SkPath[] = [];
    const pts: { x: number; y: number }[] = [];
    for (const r of routes) {
      const b = Skia.PathBuilder.Make();
      downsample(r, 400).forEach((p, i) => {
        const q = project(p);
        pts.push(q);
        if (i === 0) b.moveTo(q.x, q.y);
        else b.lineTo(q.x, q.y);
      });
      paths.push(b.build());
    }
    const fog = fogHexes(pts, width, MAP_H, HEX_R, 34, 120);
    const byLevel = [1, 2, 3].map((lvl) => Skia.Path.MakeFromSVGString(fog.filter((h) => h.level === lvl).map((h) => hexPath(h.x, h.y, HEX_R - 1)).join(' ')));
    const grid = Skia.Path.MakeFromSVGString(fog.map((h) => hexPath(h.x, h.y, HEX_R - 1)).join(' '));
    return { paths, byLevel, grid };
  }, [routes, width]);

  return (
    <View onLayout={(e: LayoutChangeEvent) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ height: MAP_H, width: '100%' }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {drawn ? (
        <Canvas style={{ width, height: MAP_H }}>
          {drawn.grid ? <Path path={drawn.grid} style="stroke" strokeWidth={1} color={colors.border} opacity={0.5} /> : null}
          {drawn.byLevel.map((p, i) => (p ? <Path key={i} path={p} color={colors.bg} opacity={FOG_OPACITY[i] ?? 0.9} /> : null))}
          <Group>
            {drawn.paths.map((p, i) => (
              <Group key={i}>
                <Path path={p} style="stroke" strokeWidth={7} strokeCap="round" strokeJoin="round" color={colors.glow} start={0} end={end}>
                  <BlurMask blur={6} style="normal" />
                </Path>
                <Path path={p} style="stroke" strokeWidth={2.6} strokeCap="round" strokeJoin="round" color={colors.accent} start={0} end={end} />
              </Group>
            ))}
          </Group>
        </Canvas>
      ) : null}
    </View>
  );
}

/** Atlas (design round 4/5): your own roads and totals. No other riders, no rankings, no speed. */
export default function AtlasScreen() {
  const units = useSettings().data?.units ?? 'metric';
  const routes = useAtlasRoutes().data;
  const stats = useStats({}).data;
  const decoded = useMemo(() => (routes ?? []).map((r) => decodePolyline(r.polyline)).filter((r) => r.length >= 2), [routes]);
  const fmtD = (v: number) => formatDistance(v, units);
  const dist = stats ? displayMeasured('Ridden', stats.distanceM, fmtD, { nullReason: 'no GPS distance yet' }) : null;
  // "Farthest" is the longest by distance among reliable rides, not the longest by time (audit H2).
  const farthest = stats ? displayMeasured('Farthest ride', stats.longestByDistance?.distanceM, fmtD, { nullReason: 'no reliable GPS ride yet' }) : null;
  return (
    <Screen testID="atlas">
      <View style={{ gap: 2 }}>
        <Text variant="tag" tone="text3">
          Atlas
        </Text>
        <Text variant="display" accessibilityRole="header">
          {"Roads you’ve ridden"}
        </Text>
      </View>
      {routes === undefined ? null : decoded.length === 0 ? (
        <EmptyState icon="map-outline" title="Your map is still in the fog" body="Ride with GPS on and every road you take lights up here, ride after ride." />
      ) : (
        <View style={{ marginHorizontal: -space.md }}>
          <AtlasCanvas routes={decoded} />
        </View>
      )}
      <Card>
        {stats ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: space.md }}>
            <View style={{ width: '50%', gap: 2 }} testID="atlas-ridden">
              <Text variant="tag" tone="text3">
                Ridden
              </Text>
              {dist ? <MeasuredOdometer display={dist} size={26} delayMs={500} /> : null}
            </View>
            <View style={{ width: '50%', gap: 2 }} testID="atlas-rides">
              <Text variant="tag" tone="text3">
                Rides
              </Text>
              <Odometer value={formatNumber(stats.rideCount)} size={26} delayMs={500} />
            </View>
            <View style={{ width: '50%', gap: 2 }} testID="atlas-corners">
              <Text variant="tag" tone="text3">
                Corners
              </Text>
              <Odometer value={formatNumber(stats.cornerCount)} size={26} delayMs={500} />
            </View>
            <View style={{ width: '50%', gap: 2 }} testID="atlas-farthest">
              <Text variant="tag" tone="text3">
                Farthest ride
              </Text>
              {farthest ? <MeasuredOdometer display={farthest} size={26} delayMs={500} /> : null}
            </View>
          </View>
        ) : null}
      </Card>
      <Text variant="caption" tone="text3">
        Only your own rides, kept on this phone. Lines come from each ride’s GPS.
        {stats && stats.ridesWithUnknownDistance > 0
          ? ` ${stats.ridesWithUnknownDistance} ride${stats.ridesWithUnknownDistance === 1 ? '' : 's'} without GPS count in Rides and Corners but not in Ridden or on the map.`
          : ''}
      </Text>
    </Screen>
  );
}
