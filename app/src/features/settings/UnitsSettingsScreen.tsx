import { Stack } from 'expo-router';

import { useSetSetting, useSettings } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { formatDistance, formatSpeed } from '@/format/units';

export default function UnitsSettingsScreen() {
  const s = useSettings().data;
  const set = useSetSetting();
  const units = s?.units ?? 'metric';
  return (
    <Screen header>
      <Stack.Screen options={{ title: 'Units' }} />
      <Card>
        <Segmented
          options={[
            { value: 'metric', label: 'Metric' },
            { value: 'imperial', label: 'Imperial' },
          ]}
          value={units}
          onChange={(v) => set.mutate({ key: 'units', value: v })}
          testID="units"
        />
        <Text tone="text2">
          Example: {formatSpeed(16.67, units).value} {formatSpeed(16.67, units).unit} · {formatDistance(64200, units).value} {formatDistance(64200, units).unit}
        </Text>
        <Text variant="caption" tone="text3">
          Only the display changes. Rides are stored in SI units.
        </Text>
      </Card>
    </Screen>
  );
}
