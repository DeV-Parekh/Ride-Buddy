import { Canvas, Circle, Path, Skia, Text as SkText, useFont } from '@shopify/react-native-skia';
import { useMemo } from 'react';
import { View } from 'react-native';
import { useDerivedValue } from 'react-native-reanimated';

import { liveLeanView } from '@/analysis/live';
import { useTheme } from '@/design/theme';
import type { LiveMetrics } from '@/engine/types';

import { useLiveSharedValue } from './useLiveValue';

const MAX_DEG = 60;
const TITILLIUM_BOLD = require('../../../assets/fonts/TitilliumWeb-Bold.ttf') as number;

// The dial follows the same lean as the numbers beside it (bike lean when the engine reports it, CONTRACTS §3.3 v1.8).
const clampDeg = (v: number) => Math.max(-MAX_DEG, Math.min(MAX_DEG, (v * 180) / Math.PI));
const selectLean = (m: LiveMetrics | null): number => {
  const v = liveLeanView(m).cur.value;
  return v == null ? 0 : clampDeg(v);
};
// −1 = no max yet: the marker is hidden instead of sitting at 0°, which would read as a measured value (audit L11).
const selectMaxL = (m: LiveMetrics | null) => {
  const v = liveLeanView(m).maxL.value;
  return v == null ? -1 : Math.min(MAX_DEG, Math.abs(clampDeg(v)));
};
const selectMaxR = (m: LiveMetrics | null) => {
  const v = liveLeanView(m).maxR.value;
  return v == null ? -1 : Math.min(MAX_DEG, Math.abs(clampDeg(v)));
};

/**
 * TFT-style lean dial (design round 5): ticks every 5° with 15/30/45 marked, an accent wedge from upright to the
 * current lean, a needle, and accent triangles at the ride's max left/right. ±60° maps to ±90° on the dial. The
 * numbers beside the dial carry the values, so colour is never the only cue.
 */
export function LeanArc({ width, height }: { width: number; height: number }) {
  const { colors } = useTheme();
  const font = useFont(TITILLIUM_BOLD, 12);
  const lean = useLiveSharedValue(selectLean);
  const maxL = useLiveSharedValue(selectMaxL, 300);
  const maxR = useLiveSharedValue(selectMaxR, 300);
  const cx = width / 2;
  const cy = height - 10;
  const r = Math.min(width / 2 - 20, height - 22);

  const toXY = (deg: number, radius: number) => {
    'worklet';
    const a = ((deg / MAX_DEG) * 90 - 90) * (Math.PI / 180);
    return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
  };

  const { minor, major, labels } = useMemo(() => {
    const mi = Skia.PathBuilder.Make();
    const ma = Skia.PathBuilder.Make();
    const lb: { x: number; y: number; t: string }[] = [];
    for (let d = -MAX_DEG; d <= MAX_DEG; d += 5) {
      const isMajor = d % 15 === 0;
      const a = toXY(d, r);
      const b = toXY(d, r - (isMajor ? 14 : 7));
      (isMajor ? ma : mi).moveTo(a.x, a.y).lineTo(b.x, b.y);
      if (isMajor && d !== 0 && Math.abs(d) !== MAX_DEG) {
        const p = toXY(d, r - 28);
        lb.push({ x: p.x, y: p.y + 4, t: String(Math.abs(d)) });
      }
    }
    return { minor: mi.build(), major: ma.build(), labels: lb };
    // toXY depends only on cx, cy, r.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cx, cy, r]);

  const wedge = useDerivedValue(() => {
    const l = lean.get();
    const b = Skia.PathBuilder.Make();
    if (Math.abs(l) < 0.5) return b.build();
    const rr = r + 5;
    // Dial angle of 0° lean is -90° (straight up); sweep toward the lean side.
    b.addArc({ x: cx - rr, y: cy - rr, width: 2 * rr, height: 2 * rr }, -90, (l / MAX_DEG) * 90);
    return b.build();
  });
  const needle = useDerivedValue(() => {
    const tip = toXY(lean.get(), r - 4);
    return Skia.PathBuilder.Make().moveTo(cx, cy).lineTo(tip.x, tip.y).build();
  });
  const tri = (deg: number) => {
    'worklet';
    const a = toXY(deg, r + 6);
    const b = toXY(deg - 3, r + 17);
    const c = toXY(deg + 3, r + 17);
    return Skia.PathBuilder.Make().moveTo(a.x, a.y).lineTo(b.x, b.y).lineTo(c.x, c.y).close().build();
  };
  const markL = useDerivedValue(() => (maxL.get() < 0 ? Skia.PathBuilder.Make().build() : tri(-maxL.get())));
  const markR = useDerivedValue(() => (maxR.get() < 0 ? Skia.PathBuilder.Make().build() : tri(maxR.get())));

  return (
    <View style={{ width, height }} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <Canvas style={{ width, height }}>
        <Path path={minor} style="stroke" strokeWidth={1.5} color={colors.text} opacity={0.5} />
        <Path path={major} style="stroke" strokeWidth={2.5} color={colors.text} />
        {font ? labels.map((l) => <SkText key={`${l.t}-${Math.round(l.x)}`} x={l.x - font.measureText(l.t).width / 2} y={l.y} text={l.t} font={font} color={colors.text2} />) : null}
        <Path path={wedge} style="stroke" strokeWidth={6} color={colors.accent} strokeCap="round" />
        <Path path={markL} color={colors.accent} />
        <Path path={markR} color={colors.accent} />
        <Path path={needle} style="stroke" strokeWidth={5} color={colors.text} strokeCap="round" />
        <Circle cx={cx} cy={cy} r={9} color={colors.bg} />
        <Circle cx={cx} cy={cy} r={9} style="stroke" strokeWidth={2.5} color={colors.text} />
      </Canvas>
    </View>
  );
}
