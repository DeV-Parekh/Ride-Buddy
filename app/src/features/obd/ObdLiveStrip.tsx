import { View } from 'react-native';

import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { radius, space } from '@/design/tokens';
import { useLiveStore } from '@/engine/liveStore';

interface ObdLiveFields {
  engineRpm?: number | null;
  coolantTempC?: number | null;
  batteryV?: number | null;
  milOn?: boolean | null;
}

const cell = (v: number | null | undefined, f: (x: number) => string) => (typeof v === 'number' && Number.isFinite(v) ? f(v) : '—');

/**
 * One fixed-height line of engine data on the riding screen (flag `obd_bike_health`; LiveMetrics.obd is null unless the
 * flag is on and an adapter delivers data, CONTRACTS §4). Renders nothing otherwise, so it never changes the screen
 * for riders without an adapter. Values the bike does not report show "—"; it subscribes on its own, so the 5 Hz
 * updates re-render only this line.
 */
export function ObdLiveStrip() {
  const obd = useLiveStore((s) => s.live?.obd ?? null) as ObdLiveFields | null;
  const { colors } = useTheme();
  if (!obd) return null;
  const mil = obd.milOn === true;
  return (
    <View
      testID="live-obd"
      accessible
      accessibilityLabel="Engine data"
      style={{ flexDirection: 'row', justifyContent: 'space-between', minHeight: 32, alignItems: 'center', paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: mil ? colors.warn : colors.border, marginBottom: space.xs }}
    >
      <Text variant="label" numeric>
        {cell(obd.engineRpm, (x) => `${Math.round(x)} rpm`)}
      </Text>
      <Text variant="label" numeric>
        {cell(obd.coolantTempC, (x) => `${Math.round(x)} °C`)}
      </Text>
      <Text variant="label" numeric>
        {cell(obd.batteryV, (x) => `${x.toFixed(1)} V`)}
      </Text>
      <Text variant="label" tone={mil ? 'warn' : 'text3'} weight={mil ? '700' : '400'}>
        {mil ? 'CHECK ENGINE' : 'MIL off'}
      </Text>
    </View>
  );
}
