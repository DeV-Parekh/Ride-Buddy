import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';

import { useBike } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { HoldButton } from '@/design/components/HoldButton';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { holdMs } from '@/design/tokens';
import { useServices } from '@/services/ServicesProvider';

import { BikePicker } from './BikePicker';

export default function BikeEditScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const isNew = id === 'new';
  const bike = useBike(isNew ? null : id);
  const { bikes } = useServices();
  const qc = useQueryClient();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const done = async () => {
    await qc.invalidateQueries({ queryKey: qk.bikes });
    router.back();
  };
  if (!isNew && bike.isLoading) return null;
  const b = bike.data;
  return (
    <Screen header testID="bike-edit">
      <Stack.Screen options={{ title: isNew ? 'Add a bike' : 'Edit bike' }} />
      <BikePicker
        key={b?.id ?? 'new'}
        {...(b ? { initial: b } : {})}
        busy={busy}
        onSave={(input) => {
          setBusy(true);
          setError(null);
          bikes
            .upsert(input)
            .then(done)
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false));
        }}
      />
      {error ? <Text tone="danger">{error}</Text> : null}
      {b && !b.isDefault ? <Button label="Make default" kind="secondary" icon="star" onPress={() => void bikes.setDefault(b.id).then(done)} /> : null}
      {b ? (
        <HoldButton
          label="Hold to remove bike"
          kind="danger"
          icon="delete"
          durationMs={holdMs.destructive}
          onComplete={() => void bikes.remove(b.id).then(done)}
          accessibilityHint="Rides keep their record of this bike"
        />
      ) : null}
    </Screen>
  );
}
