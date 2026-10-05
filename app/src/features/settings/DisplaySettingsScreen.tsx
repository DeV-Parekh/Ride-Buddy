import { Stack } from 'expo-router';
import { View } from 'react-native';

import { useSetSetting, useSettings } from '@/data/hooks';
import { setHapticsEnabled } from '@/design/haptics';
import { Card } from '@/design/components/Card';
import { Segmented, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { palettes, radius, space } from '@/design/tokens';

function Swatch({ scheme, label }: { scheme: 'sunDark' | 'sunLight'; label: string }) {
  const p = palettes[scheme];
  return (
    <View style={{ flex: 1, padding: space.md, borderRadius: radius.md, backgroundColor: p.bg, borderWidth: 2, borderColor: p.border, alignItems: 'center' }}>
      <Text variant="liveMedium" style={{ color: p.text }} numeric>
        64
      </Text>
      <Text variant="label" style={{ color: p.accent }} weight="700">
        {label}
      </Text>
    </View>
  );
}

/** Live screen options: keep-awake by placement (D-B), sunlight mode and its two variants (D-C), haptics, live rate. */
export default function DisplaySettingsScreen() {
  const s = useSettings().data;
  const set = useSetSetting();
  if (!s) return null;
  return (
    <Screen header>
      <Stack.Screen options={{ title: 'Live screen & display' }} />
      <Card title="Keep the screen on during a ride">
        <Segmented
          options={[
            { value: 'byPlacement', label: 'When mounted' },
            { value: 'on', label: 'Always' },
            { value: 'off', label: 'Never' },
          ]}
          value={s.keepScreenOnDuringRide}
          onChange={(v) => set.mutate({ key: 'keepScreenOnDuringRide', value: v })}
          testID="keep-screen-on"
        />
        <Text variant="label" tone="text2">
          In a pocket a lit screen only drains the battery and invites accidental touches. Recording never needs the screen.
        </Text>
      </Card>
      <Card title="Sunlight mode (live screen)">
        <Segmented
          options={[
            { value: 'off', label: 'Off' },
            { value: 'auto', label: 'Auto' },
            { value: 'on', label: 'On' },
          ]}
          value={s.sunlightMode}
          onChange={(v) => set.mutate({ key: 'sunlightMode', value: v })}
          testID="sunlight-mode"
        />
        <Text variant="label" tone="text2">
          Auto switches when the screen is at (near) full brightness. Pick the style you can read best in bright sun:
        </Text>
        <View style={{ flexDirection: 'row', gap: space.sm }}>
          <Swatch scheme="sunDark" label="Black" />
          <Swatch scheme="sunLight" label="White" />
        </View>
        <Segmented
          options={[
            { value: 'dark', label: 'Black background' },
            { value: 'light', label: 'White background' },
          ]}
          value={s.sunlightVariant}
          onChange={(v) => set.mutate({ key: 'sunlightVariant', value: v })}
          testID="sunlight-variant"
        />
      </Card>
      <Card>
        <SwitchRow
          title="Haptics"
          subtitle="Vibration on start, hold progress and stop"
          value={s.haptics}
          onChange={(v) => {
            setHapticsEnabled(v);
            set.mutate({ key: 'haptics', value: v });
          }}
        />
        <Text variant="label" tone="text2">
          Live screen update rate
        </Text>
        <Segmented
          options={[
            { value: '1', label: '1 / s' },
            { value: '2', label: '2 / s' },
            { value: '5', label: '5 / s' },
          ]}
          value={String(s.liveRateHz) as '1' | '2' | '5'}
          onChange={(v) => set.mutate({ key: 'liveRateHz', value: Number(v) as 1 | 2 | 5 })}
        />
        <Text variant="caption" tone="text3">
          Applies from the next ride. Recording always runs at full sensor rate.
        </Text>
      </Card>
    </Screen>
  );
}
