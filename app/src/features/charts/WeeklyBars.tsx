import { View } from 'react-native';
import { Bar, CartesianChart } from 'victory-native';

import { useTheme } from '@/design/theme';
import { Text } from '@/design/components/Text';

import { useChartFont } from './chartFont';

export interface BarDatum extends Record<string, unknown> {
  i: number;
  value: number;
}

/**
 * Bars per week/month; `labels[i]` names bucket i. The empty state comes from the ride counts, not the values: rides
 * whose distance is unknown are still rides (audit M5).
 */
export function WeeklyBars({
  values,
  labels,
  format,
  rideCounts,
  height = 180,
  testID,
}: {
  values: readonly number[];
  labels: readonly string[];
  format: (v: number) => string;
  rideCounts: readonly number[];
  height?: number;
  testID?: string;
}) {
  const { colors } = useTheme();
  const font = useChartFont(11);
  if (values.length === 0 || rideCounts.every((n) => n === 0)) return <Text tone="text2">No rides in this period.</Text>;
  const data: BarDatum[] = values.map((value, i) => ({ i, value }));
  const step = Math.max(1, Math.ceil(values.length / 6));
  return (
    <View style={{ height }} accessible accessibilityLabel={labels.map((l, i) => `${l}: ${format(values[i] ?? 0)}`).join('; ')} testID={testID}>
      <CartesianChart
        data={data}
        xKey="i"
        yKeys={['value']}
        domain={{ y: [0] }}
        domainPadding={{ left: 14, right: 14, top: 10 }}
        xAxis={{ font, labelColor: colors.text2, lineColor: colors.border, tickValues: data.filter((d) => d.i % step === 0).map((d) => d.i), formatXLabel: (v) => labels[v] ?? '' }}
        yAxis={[{ font, labelColor: colors.text2, lineColor: colors.border, tickCount: 4, formatYLabel: (v) => format(v) }]}
      >
        {({ points, chartBounds }) => <Bar points={points.value} chartBounds={chartBounds} color={colors.accent} roundedCorners={{ topLeft: 4, topRight: 4 }} innerPadding={0.3} />}
      </CartesianChart>
    </View>
  );
}
