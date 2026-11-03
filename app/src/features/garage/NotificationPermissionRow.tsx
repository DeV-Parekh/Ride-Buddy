import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Banner } from '@/design/components/Layout';
import { Button } from '@/design/components/Button';
import { useServices } from '@/services/ServicesProvider';

import { useResyncReminders } from './ReminderHost';

/** Shows a prompt when reminders cannot be delivered (notifications not allowed or not in this build). */
export function NotificationPermissionRow() {
  const { notifier } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const perm = useQuery({ queryKey: ['garage', 'notifyPermission'], queryFn: () => notifier.permission() }).data;
  if (perm === undefined || perm === 'granted') return null;
  if (perm === 'unavailable') return <Banner tone="info" title="Reminders show here only" body="This build cannot schedule phone notifications; due items still appear in the Garage." />;
  return (
    <Banner
      tone="warn"
      title="Allow notifications for reminders"
      body={perm === 'denied' ? 'Notifications are blocked for Ride Buddy. Allow them in Android Settings → Apps → Ride Buddy → Notifications.' : 'Service and document reminders arrive as notifications at 09:00.'}
      action={
        perm === 'undetermined' ? (
          <Button
            label="Allow notifications"
            kind="secondary"
            onPress={() =>
              void notifier.request().then(async () => {
                await qc.invalidateQueries({ queryKey: ['garage', 'notifyPermission'] });
                resync();
              })
            }
            testID="notify-allow"
          />
        ) : undefined
      }
    />
  );
}
