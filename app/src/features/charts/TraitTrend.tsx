import { View } from 'react-native';
import { CartesianChart, Line, Scatter } from 'victory-native';

import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';

import { useChartFont } from './chartFont';

export interface TrendPoint {
  /** Ride order (0..n-1). */
  i: number;
  score: number | null;
  strong: boolean;
}

interface Datum extends Record<string, unknown> {
  i: number;
  all: number | null;
  strong: number | null;
  weak: number | null;
}

/** A trait's score per ride (own rides only): filled points at ≥ medium confidence, hollow when low (plan §3.4 rule 9). */
export function TraitTrend({ points, height = 180 }: { points: readonly TrendPoint[]; height?: number }) {
  const { colors } = useTheme();
  const font = useChartFont(11);
  const data: Datum[] = points.map((p) => ({ i: p.i, all: p.score, strong: p.strong ? p.score : null, weak: p.strong ? null : p.score }));
  if (data.filter((d) => d.all !== null).length < 2) return <Text tone="text2">Ride a few more times to see a trend.</Text>;
  return (
    <View style={{ gap: space.xs }}>
      <View style={{ height }} accessible accessibilityLabel={`Trend over ${data.length} rides, latest score ${data[data.length - 1]?.all ?? 'not available'}`} testID="trait-trend">
        <CartesianChart
          data={data}
          xKey="i"
          yKeys={['all', 'strong', 'weak']}
          domain={{ y: [0, 100] }}
          domainPadding={{ left: 10, right: 10 }}
          xAxis={{ font, labelColor: colors.text2, lineColor: colors.border, tickCount: Math.min(6, data.length), formatXLabel: (v) => `#${v + 1}` }}
          yAxis={[{ font, labelColor: colors.text2, lineColor: colors.border, tickValues: [0, 40, 60, 80, 100] }]}
        >
          {({ points: p }) => (
            <>
              <Line points={p.all} color={colors.text3} strokeWidth={2} connectMissingData />
              <Scatter points={p.strong} radius={5} color={colors.accent} />
              <Scatter points={p.weak} radius={5} color={colors.accent} style="stroke" strokeWidth={2} />
            </>
          )}
        </CartesianChart>
      </View>
      <Text variant="caption" tone="text3">
        ● reliable · ○ early estimate. Bands: 80+ excellent, 60+ good, 40+ fair.
      </Text>
    </View>
  );
}
