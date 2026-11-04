import { useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useState } from 'react';
import { Alert } from 'react-native';

import { EXPERIMENTAL_TOGGLES, EXPERIMENTAL_WARNINGS, FLAG_INFO, OVERRIDABLE, RIDER_TOGGLES, type ExperimentalToggle, type RiderToggle } from '@/data/flags';
import { useSettings } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useServices } from '@/services/ServicesProvider';

/**
 * Feature flags (plan §2.2): the app-only v1.9 views (`RIDER_TOGGLES`) can be switched by the rider on this phone; the
 * experimental engine features (`EXPERIMENTAL_TOGGLES`: crash detection, Bike Health) can be switched on for testing
 * after a warning. Developer mode may still override `OVERRIDABLE` keys.
 */
export default function FlagsSettingsScreen() {
  const { flags, engine } = useServices();
  const dev = useSettings().data?.developerMode === true;
  const qc = useQueryClient();
  const [, force] = useState(0);

  const pushToEngine = () =>
    engine().setFeatureFlags({ obd_bike_health: flags.isOn('obd_bike_health'), crash_detection: flags.isOn('crash_detection') });

  const done = () => {
    force((n) => n + 1);
    void qc.invalidateQueries({ queryKey: ['flags'] });
  };

  const setExperimental = (key: ExperimentalToggle, on: boolean) => {
    const apply = () => {
      void flags
        .setLocalOverride(key, on ? true : null)
        .then(pushToEngine)
        .catch(() => undefined)
        .finally(done);
    };
    if (!on) {
      apply();
      return;
    }
    Alert.alert(`Turn on ${FLAG_INFO[key].title}?`, EXPERIMENTAL_WARNINGS[key], [
      { text: 'Cancel', style: 'cancel' },
      { text: 'I understand, turn on', style: 'destructive', onPress: apply },
    ]);
  };

  return (
    <Screen header testID="flags">
      <Stack.Screen options={{ title: 'Feature flags' }} />
      {flags.list().map((f) => {
        const info = FLAG_INFO[f.key];
        const status =
          info.phase2 === 'coming_soon' && !f.enabled
            ? 'Coming soon'
            : info.phase2 === 'phase3'
              ? 'Phase 3'
              : info.phase2 === 'experimental'
                ? f.enabled
                  ? 'Experimental · on'
                  : 'Experimental · off'
                : f.enabled
                  ? 'On'
                  : 'Off';
        const tone = f.enabled && info.phase2 === 'active' ? 'ok' : f.enabled && info.phase2 === 'experimental' ? 'warn' : 'neutral';
        const experimental = EXPERIMENTAL_TOGGLES.includes(f.key);
        return (
          <Card key={f.key} title={info.title} right={<Chip label={status} tone={tone} />} testID={`flag-${f.key}`}>
            <Text tone="text2">{info.description}</Text>
            <Text variant="caption" tone="text3">
              {f.key} · source: {f.source} · default {f.defaultValue ? 'on' : 'off'}
            </Text>
            {RIDER_TOGGLES.includes(f.key) ? (
              <SwitchRow
                title="Show on this phone"
                subtitle={f.source === 'local_override' ? 'Your choice (tap to change).' : `Default: ${f.defaultValue ? 'on' : 'off'}.`}
                value={f.enabled}
                onChange={(v) => {
                  void flags
                    .setLocalOverride(f.key as RiderToggle, v === f.defaultValue ? null : v)
                    .catch(() => undefined)
                    .finally(() => {
                      done();
                      // Ride screens read flags when they render; refresh what is cached.
                      void qc.invalidateQueries({ queryKey: ['ride'] });
                      void qc.invalidateQueries({ queryKey: ['rides'] });
                    });
                }}
                testID={`flag-toggle-${f.key}`}
              />
            ) : null}
            {experimental ? (
              <SwitchRow
                title="Turn on for testing (experimental)"
                subtitle={
                  f.key === 'crash_detection'
                    ? 'False alarms are possible. Applies from the next ride you start; also needs emergency contacts and your consent (Settings → Emergency & crash alarm).'
                    : 'Applies at once. Pair the adapter in Settings → Bike Health.'
                }
                value={f.enabled}
                onChange={(v) => setExperimental(f.key as ExperimentalToggle, v)}
                testID={`flag-experimental-${f.key}`}
              />
            ) : null}
            {dev && OVERRIDABLE.includes(f.key) && !experimental ? (
              <SwitchRow
                title="Developer override"
                subtitle="Local only."
                value={f.enabled}
                onChange={(v) => {
                  void flags
                    .setLocalOverride(f.key as ExperimentalToggle, v ? true : null)
                    .then(pushToEngine)
                    .catch(() => undefined)
                    .finally(done);
                }}
              />
            ) : null}
          </Card>
        );
      })}
    </Screen>
  );
}
