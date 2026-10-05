import { View } from 'react-native';
import { CartesianChart, Scatter } from 'victory-native';

import { useTheme } from '@/design/theme';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import type { BrakingPattern, Corner } from '@/engine/types';

import { useChartFont } from './chartFont';
import { cornerChartData, PATTERNS, type CornerSeriesKey } from './chartData';

const SHAPE: Record<BrakingPattern, { shape: 'circle' | 'square' | 'star'; hollow: boolean; label: string }> = {
  NONE: { shape: 'circle', hollow: true, label: '○ no braking' },
  BEFORE_TURN_IN: { shape: 'circle', hollow: false, label: '● braked before' },
  TRAIL_BRAKING: { shape: 'square', hollow: false, label: '■ trail braking' },
  MID_CORNER: { shape: 'star', hollow: false, label: '★ mid-corner' },
};

const KEYS: CornerSeriesKey[] = (['L', 'R'] as const).flatMap((s) => PATTERNS.map((p) => `${s}_${p}` as const));

/** Apex lean per corner over ride time: right above, left below; marker shape = braking pattern (plan §3.4 rule 4). */
export function CornerChart({ corners, height = 220 }: { corners: readonly Corner[]; height?: number }) {
  const { colors } = useTheme();
  const font = useChartFont();
  const data = cornerChartData(corners);
  if (data.length === 0) {
    return (
      <Text tone="text2" testID="corner-chart-empty">
        No corners with a lean value in this ride.
      </Text>
    );
  }
  const maxAbs = Math.max(15, ...data.flatMap((d) => KEYS.map((k) => Math.abs(d[k] ?? 0))));
  const lim = Math.ceil(maxAbs / 10) * 10;
  return (
    <View
      style={{ gap: space.xs }}
      accessible
      accessibilityLabel={`Corner chart: ${data.length} corners. Right-hand corners above the line, left-hand below. Maximum lean ${Math.round(maxAbs)} degrees.`}
      testID="corner-chart"
    >
      <View style={{ height }}>
        <CartesianChart
          data={data}
          xKey="tMin"
          yKeys={KEYS}
          domain={{ y: [-lim, lim] }}
          domainPadding={{ left: 8, right: 8 }}
          xAxis={{ font, labelColor: colors.text2, lineColor: colors.border, tickCount: 5, formatXLabel: (v) => `${Math.round(v)}′` }}
          yAxis={[{ font, labelColor: colors.text2, lineColor: colors.border, tickValues: [-lim, -lim / 2, 0, lim / 2, lim], formatYLabel: (v) => { const n = v ?? 0; return `${n < 0 ? 'L' : n > 0 ? 'R' : ''}${Math.abs(n)}°`; } }]}
        >
          {({ points }) =>
            KEYS.map((k) => {
              const pattern = k.slice(2) as BrakingPattern;
              const style = SHAPE[pattern];
              return (
                <Scatter
                  key={k}
                  points={points[k]}
                  shape={style.shape}
                  radius={style.shape === 'star' ? 7 : 5}
                  color={k.startsWith('L') ? colors.leanLeft : colors.leanRight}
                  style={style.hollow ? 'stroke' : 'fill'}
                  strokeWidth={2}
                />
              );
            })
          }
        </CartesianChart>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
        <Text variant="caption" tone="leanRight">
          ▲ right
        </Text>
        <Text variant="caption" tone="leanLeft">
          ▼ left
        </Text>
        {PATTERNS.map((p) => (
          <Text key={p} variant="caption" tone="text2">
            {SHAPE[p].label}
          </Text>
        ))}
      </View>
    </View>
  );
}
