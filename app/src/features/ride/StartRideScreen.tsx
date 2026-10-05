import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { canStart, readinessChecks, type ReadinessCheck } from '@/analysis/readiness';
import { useBikes, useConsents, useSetSetting, useSettings } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { HoldButton } from '@/design/components/HoldButton';
import { Icon } from '@/design/components/Icon';
import { Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { haptic } from '@/design/haptics';
import { holdMs, space, touch } from '@/design/tokens';
import { useInvalidateEngine, usePermissions, usePowerStatus, useStorageUsage } from '@/engine/hooks';
import { engineErrorCode, type EngineErrorCode } from '@/engine/types';
import { useServices } from '@/services/ServicesProvider';

const START_ERRORS: Partial<Record<EngineErrorCode, string>> = {
  PERMISSION_DENIED: 'Precise location is not allowed. Allow it and try again.',
  LOCATION_DISABLED: 'Location is switched off on the phone.',
  FGS_START_NOT_ALLOWED: 'Android only allows starting a ride while Ride Buddy is on screen. Keep the app open and try again.',
  STORAGE_LOW: 'Less than 100 MB of storage is free. Free some space first.',
  ALREADY_RECORDING: 'A ride is already recording.',
  SENSOR_UNAVAILABLE: 'This phone has no accelerometer or gyroscope, so rides cannot be analysed.',
  ENGINE_UNAVAILABLE: 'The recording engine could not be reached. Close and reopen the app.',
  UNSUPPORTED_PLATFORM: 'Recording is only available on Android.',
};

/** Pre-ride sheet (research §7.3): bike, placement, live checks; Start is a 0.6 s hold. */
export default function StartRideScreen() {
  const router = useRouter();
  const { rideService, engine, bridge } = useServices();
  const settings = useSettings().data;
  const setSetting = useSetSetting();
  const bikes = useBikes().data ?? [];
  const perms = usePermissions().data ?? null;
  const power = usePowerStatus().data ?? null;
  const storage = useStorageUsage().data ?? null;
  const consents = useConsents().data;
  const refresh = useInvalidateEngine();
  const [bikeId, setBikeId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const effectiveBike = bikeId === undefined ? (bikes.find((b) => b.isDefault)?.id ?? null) : bikeId;
  const checks = readinessChecks({ permissions: perms, power, freeBytes: storage?.freeBytes ?? null, recordingConsent: consents?.ride_recording?.granted === true });
  const ready = perms !== null && power !== null && canStart(checks);

  const fix = async (c: ReadinessCheck) => {
    try {
      switch (c.fix) {
        case 'requestLocation':
          await engine().requestPermission('location');
          break;
        case 'requestNotifications':
          await engine().requestPermission('notifications');
          break;
        case 'appSettings':
          await engine().openAppSettings();
          break;
        case 'notificationSettings':
          await engine().openPowerSettings('NOTIFICATION_SETTINGS');
          break;
        case 'locationSettings':
          await engine().openPowerSettings('LOCATION_SOURCE');
          break;
        case 'batteryGuide':
          router.push('/settings/battery');
          break;
        case 'privacy':
          router.push('/settings/privacy');
          break;
        case null:
          break;
      }
    } finally {
      refresh();
    }
  };

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      await rideService.startRide({ bikeId: effectiveBike, selfTest: false });
      await bridge.refreshActiveRide();
      haptic('confirm');
      router.replace('/ride/live');
    } catch (e) {
      const code = engineErrorCode(e);
      haptic('reject');
      setError((code && START_ERRORS[code]) ?? `Could not start: ${e instanceof Error ? e.message : String(e)}`);
      refresh();
    } finally {
      setStarting(false);
    }
  };

  const placement = settings?.defaultPlacement ?? 'BODY';

  return (
    <Screen
      header
      testID="start-ride"
      footer={
        <View style={{ gap: space.xs }}>
          {error ? (
            <Text tone="danger" testID="start-error">
              {error}
            </Text>
          ) : null}
          <HoldButton
            label={starting ? 'Starting…' : ready ? 'Hold to start' : 'Fix the checks above'}
            holdingLabel="Keep holding…"
            icon="play"
            height={touch.start}
            durationMs={holdMs.start}
            disabled={!ready || starting}
            onComplete={() => void start()}
            testID="hold-start"
          />
        </View>
      }
    >
      <Card title="Bike">
        {bikes.length === 0 ? (
          <Button label="Add your bike" kind="secondary" icon="plus" onPress={() => router.push({ pathname: '/settings/bike/[id]', params: { id: 'new' } })} />
        ) : (
          <View style={{ gap: space.xs }}>
            {[...bikes.map((b) => ({ id: b.id, label: bikeLabel(b) })), { id: null, label: 'No bike' }].map((b) => (
              <Button key={b.id ?? 'none'} label={b.label} kind={effectiveBike === b.id ? 'primary' : 'secondary'} icon={effectiveBike === b.id ? 'check' : 'motorbike'} onPress={() => setBikeId(b.id)} />
            ))}
          </View>
        )}
      </Card>
      <Card title="Phone placement">
        <Segmented
          options={[
            { value: 'BODY', label: 'Pocket' },
            { value: 'BAG', label: 'Bag' },
            { value: 'MOUNTED', label: 'Mounted' },
            { value: 'AUTO', label: 'Auto' },
          ]}
          value={placement}
          onChange={(v) => setSetting.mutate({ key: 'defaultPlacement', value: v })}
          height={touch.ride}
          testID="start-placement"
        />
        <Text variant="label" tone="text2">
          {placement === 'MOUNTED' ? 'The live screen stays on so you can glance at it.' : 'Lock the phone and put it away — recording continues with the screen off.'}
        </Text>
      </Card>
      <Card title="Checks">
        {perms === null || power === null ? <Text tone="text2">Checking…</Text> : null}
        {checks.map((c) => (
          <View key={c.id} style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: touch.min }} testID={`check-${c.id}`}>
            <Icon name={c.state === 'ok' ? 'check-circle' : c.state === 'warn' ? 'alert-circle' : 'close-circle'} tone={c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : 'danger'} />
            <View style={{ flex: 1 }}>
              <Text weight="600">{c.label}</Text>
              <Text variant="label" tone="text2">
                {c.detail}
              </Text>
            </View>
            {c.fix && c.state !== 'ok' ? <Button label="Fix" kind="secondary" onPress={() => void fix(c)} testID={`fix-${c.id}`} /> : null}
          </View>
        ))}
      </Card>
    </Screen>
  );
}
