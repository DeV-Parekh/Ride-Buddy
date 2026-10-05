import { Stack, useRouter } from 'expo-router';

import { useSetSetting, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { usePowerStatus } from '@/engine/hooks';
import { BatteryGuide } from '@/features/battery/BatteryGuide';
import { formatRideDateTime } from '@/format/time';

export default function BatterySettingsScreen() {
  const router = useRouter();
  const s = useSettings().data;
  const set = useSetSetting();
  const power = usePowerStatus().data;
  return (
    <Screen header testID="battery-settings">
      <Stack.Screen options={{ title: 'Recording reliability' }} />
      <Card title="3-minute self-check">
        <Text tone="text2">
          The real test: Ride Buddy records for 3 minutes while the phone is locked, then shows whether the sensors kept their full rate and
          nothing was interrupted.
        </Text>
        {s?.lastSelfTest ? (
          <Text tone={s.lastSelfTest.passed ? 'ok' : 'warn'} weight="600">
            Last check {formatRideDateTime(s.lastSelfTest.at, null)}: {s.lastSelfTest.passed ? 'passed' : 'failed'}
          </Text>
        ) : null}
        <Button label="Run self-check" icon="timer-play-outline" onPress={() => router.push('/self-test')} testID="run-self-test" />
      </Card>
      <BatteryGuide />
      <Button
        label="Mark the guide as done"
        kind="secondary"
        onPress={() => {
          set.mutate({ key: 'batteryGuideCompletedAt', value: new Date().toISOString() });
          set.mutate({ key: 'batteryGuideRomVersion', value: power?.rom.version ?? null });
        }}
      />
      <Button label="Background GPS after interruptions" kind="ghost" icon="crosshairs-gps" onPress={() => router.push('/settings/reliability')} />
    </Screen>
  );
}
