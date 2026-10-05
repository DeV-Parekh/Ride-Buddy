import { Canvas, Circle, Line, vec } from '@shopify/react-native-skia';
import { View } from 'react-native';
import { useDerivedValue } from 'react-native-reanimated';

import { useTheme } from '@/design/theme';
import { G0 } from '@/format/units';

import { useLiveSharedValue } from './useLiveValue';

const selectLat = (m: { latAccelMps2: { value: number | null } } | null) => Math.max(-1.2, Math.min(1.2, (m?.latAccelMps2.value ?? 0) / G0));
const selectLong = (m: { longAccelMps2: { value: number | null } } | null) => Math.max(-1.2, Math.min(1.2, (m?.longAccelMps2.value ?? 0) / G0));

/** Friction-circle view: dot = (lateral, longitudinal) g; braking moves it down; ring = 1 g. */
export function GBall({ size, braking }: { size: number; braking: boolean }) {
  const { colors } = useTheme();
  const lat = useLiveSharedValue(selectLat);
  const lon = useLiveSharedValue(selectLong);
  const c = size / 2;
  const r1 = size / 2 - 6;
  const cx = useDerivedValue(() => c + (lat.get() / 1.2) * r1);
  const cy = useDerivedValue(() => c - (lon.get() / 1.2) * r1);
  return (
    <View style={{ width: size, height: size }} importantForAccessibility="no-hide-descendants">
      <Canvas style={{ width: size, height: size }}>
        <Circle cx={c} cy={c} r={r1 / 1.2} style="stroke" strokeWidth={2} color={colors.text3} />
        <Circle cx={c} cy={c} r={r1 / 2.4} style="stroke" strokeWidth={1} color={colors.border} />
        <Line p1={vec(c, 6)} p2={vec(c, size - 6)} color={colors.border} strokeWidth={1} />
        <Line p1={vec(6, c)} p2={vec(size - 6, c)} color={colors.border} strokeWidth={1} />
        <Circle cx={cx} cy={cy} r={11} color={braking ? colors.danger : colors.accent} />
      </Canvas>
    </View>
  );
}
