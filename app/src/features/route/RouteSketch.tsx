import { Canvas, Circle, Path, Skia, type SkPath } from '@shopify/react-native-skia';
import { useState } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';

import { downsample } from '@/analysis/polyline';
import { cornerMarkers, makeProjector } from '@/analysis/route';
import { useTheme } from '@/design/theme';
import type { Corner, LatLon } from '@/engine/types';

/** Skia drawing of a route (no map tiles): used when the build has no Maps key, and for list thumbnails. */
export function RouteSketch({ points, height, corners, maxPoints = 1500, strokeWidth = 4 }: { points: readonly LatLon[]; height: number; corners?: readonly Corner[]; maxPoints?: number; strokeWidth?: number }) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const onLayout = (e: LayoutChangeEvent) => setWidth(Math.round(e.nativeEvent.layout.width));
  const pts = downsample(points, maxPoints);
  const project = width > 0 ? makeProjector(pts, width, height, strokeWidth * 3) : null;
  let path: SkPath | null = null;
  if (project && pts.length >= 2) {
    const builder = Skia.PathBuilder.Make();
    pts.forEach((p, i) => {
      const q = project(p);
      if (i === 0) builder.moveTo(q.x, q.y);
      else builder.lineTo(q.x, q.y);
    });
    path = builder.build();
  }
  const start = project && pts[0] ? project(pts[0]) : null;
  const last = pts[pts.length - 1];
  const end = project && last ? project(last) : null;
  const markers = project && corners ? cornerMarkers(corners).map((m) => ({ ...m, ...project({ lat: m.lat, lon: m.lon }) })) : [];
  return (
    <View onLayout={onLayout} style={{ height, width: '100%' }} importantForAccessibility="no-hide-descendants">
      {path ? (
        <Canvas style={{ width, height }}>
          <Path path={path} style="stroke" strokeWidth={strokeWidth} color={colors.accent} strokeJoin="round" strokeCap="round" />
          {markers.map((m) => (
            <Circle key={m.index} cx={m.x} cy={m.y} r={m.band === 'strong' ? 6 : m.band === 'moderate' ? 4.5 : 3} color={m.direction === 'LEFT' ? colors.leanLeft : colors.leanRight} />
          ))}
          {start ? <Circle cx={start.x} cy={start.y} r={strokeWidth * 1.6} color={colors.ok} /> : null}
          {end ? <Circle cx={end.x} cy={end.y} r={strokeWidth * 1.6} color={colors.danger} /> : null}
        </Canvas>
      ) : null}
    </View>
  );
}
