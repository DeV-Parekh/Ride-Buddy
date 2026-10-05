import { View } from 'react-native';
import { CartesianChart, Scatter } from 'victory-native';

import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import type { EventInfo } from '@/engine/types';

import { useChartFont } from './chartFont';
import { eventsChartData } from './chartData';

/** Braking (below) and acceleration (above) events over the ride, peak in g (plan §3.4 rule 5). */
export function EventsTimeline({ braking, accel, height = 180 }: { braking: readonly EventInfo[]; accel: readonly EventInfo[]; height?: number }) {
  const { colors } = useTheme();
  const font = useChartFont();
  const data = eventsChartData(braking, accel);
  if (data.length === 0) return <Text tone="text2">No braking or acceleration events were detected.</Text>;
  const maxG = Math.max(0.3, ...data.map((d) => Math.max(Math.abs(d.braking ?? 0), Math.abs(d.brakingInCorner ?? 0), d.accel ?? 0)));
  const lim = Math.ceil(maxG * 10) / 10;
  return (
    <View style={{ gap: space.xs }} accessible accessibilityLabel={`${braking.length} braking and ${accel.length} acceleration events over the ride`} testID="events-timeline">
      <View style={{ height }}>
        <CartesianChart
          data={data}
          xKey="tMin"
          yKeys={['braking', 'brakingInCorner', 'accel']}
          domain={{ y: [-lim, lim] }}
          xAxis={{ font, labelColor: colors.text2, lineColor: colors.border, tickCount: 5, formatXLabel: (v) => `${Math.round(v)}′` }}
          yAxis={[{ font, labelColor: colors.text2, lineColor: colors.border, tickValues: [-lim, 0, lim], formatYLabel: (v) => `${Math.abs(Number(v)).toFixed(1)} g` }]}
        >
          {({ points }) => (
            <>
              <Scatter points={points.braking} radius={4} color={colors.danger} />
              <Scatter points={points.brakingInCorner} radius={5} shape="star" color={colors.warn} />
              <Scatter points={points.accel} radius={4} color={colors.ok} />
            </>
          )}
        </CartesianChart>
      </View>
      <View style={{ flexDirection: 'row', gap: space.md, flexWrap: 'wrap' }}>
        <Text variant="caption" tone="danger">
          ● braking
        </Text>
        <Text variant="caption" tone="warn">
          ★ braking in a corner
        </Text>
        <Text variant="caption" tone="ok">
          ● acceleration
        </Text>
      </View>
    </View>
  );
}
