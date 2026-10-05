import { Stack } from 'expo-router';

import { useSetSetting, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useInvalidateEngine, usePermissions } from '@/engine/hooks';
import { useServices } from '@/services/ServicesProvider';

/**
 * Background-location opt-in (plan D9). Only matters when Android kills the recording and the engine restarts it in
 * the background: without "Allow all the time" it cannot get GPS and asks you to tap to resume.
 */
export default function ReliabilitySettingsScreen() {
  const { engine } = useServices();
  const perms = usePermissions().data;
  const s = useSettings().data;
  const set = useSetSetting();
  const refresh = useInvalidateEngine();
  const granted = perms?.backgroundLocation === 'granted';
  return (
    <Screen header>
      <Stack.Screen options={{ title: 'Background GPS' }} />
      <Card title="Resume GPS automatically" right={<Chip label={granted ? 'Allowed' : 'Off'} tone={granted ? 'ok' : 'neutral'} />}>
        <Text tone="text2">
          A ride you start keeps GPS with the screen off — this is not needed for normal recording. It only helps if the phone kills the
          recording mid-ride: with “Allow all the time”, Ride Buddy can restart and get GPS again without you touching the phone. Without it,
          you get a “tap to resume” notification.
        </Text>
        <Text tone="text2">Android shows this choice on a settings page: choose “Allow all the time”. Ride Buddy still uses location only during rides you start.</Text>
        {perms?.location !== 'granted' ? <Text tone="warn">Allow precise location first.</Text> : null}
        {!granted ? (
          <Button
            label="Allow all the time"
            disabled={perms?.location !== 'granted'}
            onPress={() => {
              set.mutate({ key: 'backgroundLocationOptIn', value: true });
              void engine()
                .requestPermission('backgroundLocation')
                .catch(() => engine().openAppSettings())
                .finally(refresh);
            }}
            testID="bg-location"
          />
        ) : (
          <Button label="Change in app settings" kind="secondary" onPress={() => void engine().openAppSettings().finally(refresh)} />
        )}
        {s?.backgroundLocationOptIn && !granted ? <Text variant="caption" tone="text3">You opted in, but Android has not granted it yet.</Text> : null}
      </Card>
    </Screen>
  );
}
