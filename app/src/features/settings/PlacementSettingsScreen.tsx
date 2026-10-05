import { Stack } from 'expo-router';

import { useSetSetting, useSettings } from '@/data/hooks';
import { SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';

import { PlacementPicker } from './PlacementPicker';

export default function PlacementSettingsScreen() {
  const s = useSettings().data;
  const set = useSetSetting();
  return (
    <Screen header>
      <Stack.Screen options={{ title: 'Phone placement' }} />
      <PlacementPicker
        value={s?.defaultPlacement ?? 'BODY'}
        mountIsHandlebar={s?.mountIsHandlebar ?? true}
        onChange={(p) => set.mutate({ key: 'defaultPlacement', value: p })}
        onMountChange={(h) => set.mutate({ key: 'mountIsHandlebar', value: h })}
      />
      <SwitchRow
        title="Detect automatically"
        subtitle="Don’t tell the engine where the phone is; it works it out during the ride."
        value={s?.defaultPlacement === 'AUTO'}
        onChange={(v) => set.mutate({ key: 'defaultPlacement', value: v ? 'AUTO' : 'BODY' })}
      />
    </Screen>
  );
}
