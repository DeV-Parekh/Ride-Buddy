import { View } from 'react-native';

import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip, type ChipTone } from '@/design/components/Chip';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { useInvalidateEngine, usePermissions } from '@/engine/hooks';
import type { PermissionStatus } from '@/engine/types';
import { useServices } from '@/services/ServicesProvider';

function statusChip(s: PermissionStatus | undefined, approximate = false): { label: string; tone: ChipTone } {
  if (s === 'granted') return { label: 'Allowed', tone: 'ok' };
  if (s === 'blocked') return { label: 'Blocked — open settings', tone: 'danger' };
  if (s === 'denied') return { label: approximate ? 'Approximate only' : 'Not allowed', tone: 'warn' };
  return { label: 'Not asked yet', tone: 'neutral' };
}

/**
 * Permission rationale cards (research §8.1). The engine owns the requests (plan D8). Background location is not
 * asked here (plan D9): a ride you start keeps GPS with the screen off.
 */
export function PermissionCards() {
  const { engine } = useServices();
  const perms = usePermissions();
  const refresh = useInvalidateEngine();
  const p = perms.data;

  const request = async (kind: 'location' | 'notifications') => {
    const current = kind === 'location' ? p?.location : p?.notifications;
    try {
      if (current === 'blocked') await engine().openAppSettings();
      else await engine().requestPermission(kind);
    } finally {
      refresh();
    }
  };

  const loc = statusChip(p?.location, true);
  const notif = statusChip(p?.notifications);
  return (
    <View style={{ gap: space.md }}>
      <Card title="Precise location" right={<Chip label={loc.label} tone={loc.tone} />} testID="perm-location">
        <Text tone="text2">
          Needed for speed, distance, your route and lean angle. GPS is used only while a ride you started is recording, and it keeps
          working with the screen off because you start the ride yourself.
        </Text>
        <Text tone="text2">
          Choose <Text weight="700">“While using the app”</Text> and keep <Text weight="700">“Precise”</Text> on. “Only this time” works, but
          if the phone interrupts a ride, GPS cannot reconnect until you open the app again.
        </Text>
        {p && !p.locationServicesEnabled ? <Text tone="warn">Location is switched off on this phone. Turn it on in quick settings.</Text> : null}
        {p?.location !== 'granted' ? (
          <Button label={p?.location === 'blocked' ? 'Open app settings' : 'Allow location'} onPress={() => void request('location')} testID="perm-location-btn" />
        ) : null}
      </Card>
      <Card title="Notifications" right={<Chip label={notif.label} tone={notif.tone} />} testID="perm-notifications">
        <Text tone="text2">
          Shows the recording status while you ride and alerts you if the phone interrupts a recording (“tap to resume”). Recording still
          works without it, but you will not see these alerts.
        </Text>
        {p?.notifications !== 'granted' ? (
          <Button
            label={p?.notifications === 'blocked' ? 'Open app settings' : 'Allow notifications'}
            kind="secondary"
            onPress={() => void request('notifications')}
            testID="perm-notifications-btn"
          />
        ) : null}
      </Card>
    </View>
  );
}
