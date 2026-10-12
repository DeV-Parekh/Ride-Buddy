import { Canvas, Group, Oval, Path, RadialGradient, Skia, vec } from '@shopify/react-native-skia';
import { useEffect, useMemo, useState } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';
import { Easing, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { useReduceMotion } from '@/design/motion';
import { useTheme } from '@/design/theme';

/** Line drawing of a roadster in a 420 × 230 box (design round 5). `accent` strokes take the theme accent. */
const LINES: { d: string; accent?: boolean; width?: number; faint?: boolean }[] = [
  { d: 'M148 168 A56 56 0 1 1 36 168 A56 56 0 1 1 148 168' },
  { d: 'M132 168 A40 40 0 1 1 52 168 A40 40 0 1 1 132 168', faint: true },
  { d: 'M382 168 A56 56 0 1 1 270 168 A56 56 0 1 1 382 168' },
  { d: 'M366 168 A40 40 0 1 1 286 168 A40 40 0 1 1 366 168', faint: true },
  { d: 'M99 168 A7 7 0 1 1 85 168 A7 7 0 1 1 99 168', accent: true },
  { d: 'M333 168 A7 7 0 1 1 319 168 A7 7 0 1 1 333 168', accent: true },
  { d: 'M92 168 L196 150' },
  { d: 'M150 158 L178 102', accent: true, width: 3 },
  { d: 'M190 112 L246 112 L256 150 L232 172 L196 168 L182 140 Z' },
  { d: 'M200 124 L238 124 M198 136 L242 136 M200 148 L236 148', faint: true },
  { d: 'M236 168 C210 186 160 190 128 184 L96 176', width: 2.6 },
  { d: 'M178 102 L276 84 L292 112 L256 150' },
  { d: 'M196 112 L270 92' },
  { d: 'M200 94 C206 70 236 60 264 64 C282 66 290 76 288 88 L276 94 Z', accent: true },
  { d: 'M200 94 L140 98 C128 99 120 94 112 92 L106 96 L136 106 L180 104' },
  { d: 'M110 92 L92 110 M84 112 L118 104' },
  { d: 'M290 74 L326 168', width: 3 },
  { d: 'M300 74 L334 162', faint: true },
  { d: 'M327 76 A15 15 0 1 1 297 76 A15 15 0 1 1 327 76' },
  { d: 'M320 76 A8 8 0 1 1 304 76 A8 8 0 1 1 320 76', accent: true },
  { d: 'M282 60 L296 58 L306 46 M282 60 L270 54' },
  { d: 'M292 132 C302 118 322 112 344 118' },
  { d: 'M70 128 C82 116 104 112 124 118' },
];

/** The rider's bike, drawn on as the Garage opens (stroke reveal, ~1.3 s). Decorative: hidden from screen readers. */
export function BikeArt({ height = 170 }: { height?: number }) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const reduced = useReduceMotion();
  const end = useSharedValue(0);
  useEffect(() => {
    end.set(reduced ? 1 : withDelay(150, withTiming(1, { duration: 1300, easing: Easing.bezier(0.4, 0, 0.2, 1) })));
  }, [end, reduced]);
  const paths = useMemo(() => LINES.map((l) => ({ ...l, path: Skia.Path.MakeFromSVGString(l.d) })), []);
  const scale = width > 0 ? Math.min(width / 420, height / 230) : 0;
  const dx = width > 0 ? (width - 420 * scale) / 2 : 0;
  return (
    <View onLayout={(e: LayoutChangeEvent) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ height, width: '100%' }} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      {width > 0 ? (
        <Canvas style={{ width, height }}>
          {/* Floor light under the bike, in the theme's glow colour. */}
          <Oval x={width * 0.1} y={height * 0.72} width={width * 0.8} height={height * 0.28}>
            <RadialGradient c={vec(width / 2, height * 0.86)} r={width * 0.4} colors={[colors.glow, 'transparent']} />
          </Oval>
          <Group transform={[{ translateX: dx }, { translateY: (height - 230 * scale) / 2 }, { scale }]}>
            {paths.map((p, i) =>
              p.path ? (
                <Path
                  key={i}
                  path={p.path}
                  style="stroke"
                  strokeWidth={(p.width ?? 2.1) / Math.max(scale, 0.5)}
                  strokeCap="round"
                  strokeJoin="round"
                  color={p.accent ? colors.accent : colors.text}
                  opacity={p.faint ? 0.55 : 1}
                  start={0}
                  end={end}
                />
              ) : null,
            )}
          </Group>
        </Canvas>
      ) : null}
    </View>
  );
}
