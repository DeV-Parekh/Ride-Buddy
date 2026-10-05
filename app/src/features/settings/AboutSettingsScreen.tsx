import { useQueryClient } from '@tanstack/react-query';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { Stack } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable } from 'react-native';

import { useSetSetting, useSettings } from '@/data/hooks';
import { Banner, ListRow } from '@/design/components/Layout';
import { Card } from '@/design/components/Card';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useCapabilities } from '@/engine/hooks';
import { mapsEnabled } from '@/features/route/RouteView';
import { sentryDsn } from '@/services/sentry';
import { useServices } from '@/services/ServicesProvider';

const LICENCES = [
  'Inter typeface — SIL Open Font License 1.1',
  'React Native, Expo, expo-router — MIT',
  'React Native Skia, FlashList (Shopify) — MIT',
  'Victory Native — MIT',
  'react-native-maps — MIT',
  'TanStack Query, zustand, zod — MIT',
  'Material Design Icons (@expo/vector-icons) — Apache 2.0 / MIT',
  'kotlinx.serialization — Apache 2.0',
];

export default function AboutSettingsScreen() {
  const caps = useCapabilities();
  const s = useSettings().data;
  const set = useSetSetting();
  const { flags } = useServices();
  const qc = useQueryClient();
  const taps = useRef(0);
  const [hint, setHint] = useState<string | null>(null);
  const extra = (Constants.expoConfig?.extra ?? {}) as { buildSha?: string; channel?: string };

  const tapVersion = () => {
    if (s?.developerMode) return;
    taps.current += 1;
    const left = 7 - taps.current;
    if (left <= 0) {
      set.mutate({ key: 'developerMode', value: true });
      void flags.load(true).then(() => qc.invalidateQueries({ queryKey: ['flags'] }));
      setHint('Developer mode is on.');
    } else if (left <= 3) {
      setHint(`${left} more tap${left === 1 ? '' : 's'} for developer mode`);
    }
  };

  return (
    <Screen header testID="about">
      <Stack.Screen options={{ title: 'About' }} />
      <Banner tone="warn" title="Internal test build" body="Not from the Play Store. Shared directly for testing. Update by installing a newer APK over this one — never uninstall, or your rides are lost." />
      <Card>
        <Pressable onPress={tapVersion} accessibilityRole="button" accessibilityLabel="App version">
          <ListRow title="Version" value={`${Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '?'} (${Application.nativeBuildVersion ?? '?'})`} icon="tag" />
        </Pressable>
        <ListRow title="Build" value={`${(extra.buildSha ?? 'local').slice(0, 7)} · ${extra.channel ?? 'dev'}`} icon="source-commit" />
        <ListRow title="Recording engine" value={caps.data?.engineVersion ?? 'not available'} icon="engine" />
        <ListRow title="Analysis core" value={caps.data?.coreVersion ?? 'not available'} icon="function-variant" />
        <ListRow title="Maps" value={mapsEnabled() ? 'Google Maps' : 'Off (drawn routes)'} icon="map" />
        <ListRow title="Crash reporting" value={sentryDsn() !== null ? 'Available (needs your consent)' : 'Not in this build'} icon="bug-check" />
        <ListRow title="Developer mode" value={s?.developerMode ? 'On' : 'Off'} icon="dev-to" />
        {s?.developerMode ? <ListRow title="Turn developer mode off" icon="close" onPress={() => set.mutate({ key: 'developerMode', value: false })} /> : null}
        {hint ? <Text tone="text2">{hint}</Text> : null}
      </Card>
      {caps.data ? (
        <Card title="This phone">
          <Text tone="text2">
            {caps.data.manufacturer} {caps.data.model} · Android {caps.data.osVersion} (API {caps.data.sdkInt})
          </Text>
          <Text tone="text2">
            {caps.data.rom.name ?? caps.data.rom.family} {caps.data.rom.version ?? ''} · barometer {caps.data.sensors.baro ? 'yes' : 'no'} · gyroscope {caps.data.sensors.gyro ? 'yes' : 'no'}
          </Text>
        </Card>
      ) : null}
      <Card title="Open-source licences">
        {LICENCES.map((l) => (
          <Text key={l} variant="label" tone="text2">
            {l}
          </Text>
        ))}
      </Card>
    </Screen>
  );
}
