import { useCallback, useEffect } from 'react';

import { isRecordingState, useLiveStore } from '@/engine/liveStore';
import type { Services } from '@/services';
import { syncReminders } from '@/services/garageService';
import { reportError } from '@/services/reportError';
import { useServices } from '@/services/ServicesProvider';

/** Re-plans reminders in the background; never while a ride is recording, and errors never surface as crashes. */
export function runReminderSync(s: Services, announceKm: boolean): Promise<void> {
  if (!s.flags.isOn('garage_reminders')) return Promise.resolve();
  if (isRecordingState(useLiveStore.getState().engineState)) return Promise.resolve();
  return syncReminders({ garage: s.garage, bikes: s.bikes, notifier: s.notifier, now: new Date(), announceKm })
    .then(() => undefined)
    .catch((e: unknown) => reportError(e));
}

export function useResyncReminders(): () => void {
  const s = useServices();
  return useCallback(() => void runReminderSync(s, false), [s]);
}

/**
 * Mounted once beside the engine bridge (A2): plans the local reminders at start and after every saved ride (when
 * km-based items may have become due). It only reads the local database after a ride is saved; it is not on the
 * recording path and does nothing while a ride is recording.
 */
export function ReminderHost({ enabled }: { enabled: boolean }) {
  const s = useServices();
  useEffect(() => {
    if (!enabled) return;
    void runReminderSync(s, false);
    return s.rideService.onChanged(() => void runReminderSync(s, true));
  }, [s, enabled]);
  return null;
}
