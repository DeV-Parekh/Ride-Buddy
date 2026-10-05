import { Stack, useRouter } from 'expo-router';

import { useBikes } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { EmptyState, ListRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';

export default function BikesSettingsScreen() {
  const router = useRouter();
  const bikes = useBikes().data ?? [];
  return (
    <Screen header testID="bikes">
      <Stack.Screen options={{ title: 'Bikes' }} />
      {bikes.length === 0 ? (
        <EmptyState icon="motorbike" title="No bikes yet" body="Add your bike so rides and progress can be shown per bike." />
      ) : (
        <Card>
          {bikes.map((b) => (
            <ListRow
              key={b.id}
              title={bikeLabel(b)}
              subtitle={b.year != null ? String(b.year) : undefined}
              icon="motorbike"
              right={b.isDefault ? <Chip label="Default" tone="accent" /> : undefined}
              onPress={() => router.push({ pathname: '/settings/bike/[id]', params: { id: b.id } })}
            />
          ))}
        </Card>
      )}
      <Button label="Add a bike" icon="plus" onPress={() => router.push({ pathname: '/settings/bike/[id]', params: { id: 'new' } })} testID="add-bike" />
    </Screen>
  );
}
