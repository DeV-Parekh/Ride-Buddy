import { Canvas, Circle, Path, Skia } from '@shopify/react-native-skia';
import { View } from 'react-native';
import { useDerivedValue } from 'react-native-reanimated';

import { useTheme } from '@/design/theme';

import { useLiveSharedValue } from './useLiveValue';

const MAX_DEG = 60;

const selectLean = (m: { leanRad: { value: number | null } } | null): number => {
  const v = m?.leanRad.value;
  if (v == null) return 0;
  return Math.max(-MAX_DEG, Math.min(MAX_DEG, (v * 180) / Math.PI));
};
const selectMaxL = (m: { maxLeanLeftRad: { value: number | null } } | null) => Math.min(MAX_DEG, ((m?.maxLeanLeftRad.value ?? 0) * 180) / Math.PI);
const selectMaxR = (m: { maxLeanRightRad: { value: number | null } } | null) => Math.min(MAX_DEG, ((m?.maxLeanRightRad.value ?? 0) * 180) / Math.PI);

/**
 * Semicircle lean gauge (0–60° each side). Needle = current lean (+ right), ticks = max left/right. Colour is not the
 * only cue: the L/R numbers beside the arc carry the values.
 */
export function LeanArc({ width, height }: { width: number; height: number }) {
  const { colors } = useTheme();
  const lean = useLiveSharedValue(selectLean);
  const maxL = useLiveSharedValue(selectMaxL, 300);
  const maxR = useLiveSharedValue(selectMaxR, 300);
  const cx = width / 2;
  const cy = height - 8;
  const r = Math.min(width / 2 - 16, height - 24);

  const arc = Skia.PathBuilder.Make().addArc({ x: cx - r, y: cy - r, width: 2 * r, height: 2 * r }, 180, 180).build();

  // 0° lean points straight up; ±60° maps to ±90° on the dial.
  const toXY = (deg: number, radius: number) => {
    'worklet';
    const a = ((deg / MAX_DEG) * 90 - 90) * (Math.PI / 180);
    return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
  };
  const needle = useDerivedValue(() => {
    const tip = toXY(lean.get(), r - 6);
    return Skia.PathBuilder.Make().moveTo(cx, cy).lineTo(tip.x, tip.y).build();
  });
  const tickL = useDerivedValue(() => {
    const a = toXY(-maxL.get(), r - 14);
    const b = toXY(-maxL.get(), r + 10);
    return Skia.PathBuilder.Make().moveTo(a.x, a.y).lineTo(b.x, b.y).build();
  });
  const tickR = useDerivedValue(() => {
    const a = toXY(maxR.get(), r - 14);
    const b = toXY(maxR.get(), r + 10);
    return Skia.PathBuilder.Make().moveTo(a.x, a.y).lineTo(b.x, b.y).build();
  });

  return (
    <View style={{ width, height }} importantForAccessibility="no-hide-descendants">
      <Canvas style={{ width, height }}>
        <Path path={arc} style="stroke" strokeWidth={10} color={colors.surface2} strokeCap="round" />
        <Path path={tickL} style="stroke" strokeWidth={6} color={colors.leanLeft} strokeCap="round" />
        <Path path={tickR} style="stroke" strokeWidth={6} color={colors.leanRight} strokeCap="round" />
        <Path path={needle} style="stroke" strokeWidth={8} color={colors.text} strokeCap="round" />
        <Circle cx={cx} cy={cy} r={10} color={colors.accent} />
      </Canvas>
    </View>
  );
}
