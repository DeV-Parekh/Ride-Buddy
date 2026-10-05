import { View } from 'react-native';

import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import { formatDurationWords } from '@/format/time';

import { leanHistogramRows } from './chartData';

/** Mirrored bars: time spent per 5° of lean, left (blue) and right (violet). */
export function LeanHistogram({ left, right, binDeg }: { left: readonly number[]; right: readonly number[]; binDeg: number }) {
  const { colors } = useTheme();
  const rows = leanHistogramRows(left, right, binDeg).filter((r) => r.fromDeg >= binDeg);
  const max = Math.max(1, ...rows.map((r) => Math.max(r.leftS, r.rightS)));
  if (rows.every((r) => r.leftS + r.rightS < 0.5)) return <Text tone="text2">Not enough leaning to show a distribution.</Text>;
  return (
    <View style={{ gap: 3 }} testID="lean-histogram">
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text variant="caption" tone="leanLeft">
          ◀ LEFT
        </Text>
        <Text variant="caption" tone="leanRight">
          RIGHT ▶
        </Text>
      </View>
      {rows.map((r) => (
        <View
          key={r.fromDeg}
          style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs }}
          accessible
          accessibilityLabel={`${r.fromDeg} to ${r.toDeg} degrees: left ${formatDurationWords(r.leftS)}, right ${formatDurationWords(r.rightS)}`}
        >
          <View style={{ flex: 1, alignItems: 'flex-end' }}>
            <View style={{ width: `${(r.leftS / max) * 100}%`, height: 12, borderRadius: 3, backgroundColor: colors.leanLeft }} />
          </View>
          <Text variant="caption" tone="text2" style={{ width: 54, textAlign: 'center' }} numeric>
            {r.fromDeg}–{r.toDeg}°
          </Text>
          <View style={{ flex: 1 }}>
            <View style={{ width: `${(r.rightS / max) * 100}%`, height: 12, borderRadius: 3, backgroundColor: colors.leanRight }} />
          </View>
        </View>
      ))}
      <Text variant="caption" tone="text3">
        Time spent at each lean (moving only; upright riding below {binDeg}° not shown).
      </Text>
    </View>
  );
}
