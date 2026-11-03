import { useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useState } from 'react';

import { FLAG_INFO, OVERRIDABLE, RIDER_TOGGLES, type RiderToggle } from '@/data/flags';
import { useSettings } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useServices } from '@/services/ServicesProvider';

/**
 * Feature flags (plan §2.2): developer mode may override `obd_bike_health` locally; the app-only v1.9 views
 * (`RIDER_TOGGLES`) can be switched by the rider on this phone.
 */
export default function FlagsSettingsScreen() {
  const { flags, engine } = useServices();
  const dev = useSettings().data?.developerMode === true;
  const qc = useQueryClient();
  const [, force] = useState(0);
  return (
    <Screen header testID="flags">
      <Stack.Screen options={{ title: 'Feature flags' }} />
      {flags.list().map((f) => {
        const info = FLAG_INFO[f.key];
        const status = info.phase2 === 'coming_soon' && !f.enabled ? 'Coming soon' : info.phase2 === 'phase3' ? 'Phase 3' : f.enabled ? 'On' : 'Off';
        return (
          <Card key={f.key} title={info.title} right={<Chip label={status} tone={f.enabled && info.phase2 === 'active' ? 'ok' : 'neutral'} />} testID={`flag-${f.key}`}>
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
                      force((n) => n + 1);
                      void qc.invalidateQueries({ queryKey: ['flags'] });
                      // Ride screens read flags when they render; refresh what is cached.
                      void qc.invalidateQueries({ queryKey: ['ride'] });
                      void qc.invalidateQueries({ queryKey: ['rides'] });
                    });
                }}
                testID={`flag-toggle-${f.key}`}
              />
            ) : null}
            {dev && OVERRIDABLE.includes(f.key) ? (
              <SwitchRow
                title="Developer override"
                subtitle="Local only. For testing the OBD adapter flow."
                value={f.enabled}
                onChange={(v) => {
                  void flags
                    .setLocalOverride('obd_bike_health', v ? true : null)
                    .then(() => engine().setFeatureFlags({ obd_bike_health: flags.isOn('obd_bike_health'), crash_detection: flags.isOn('crash_detection') }))
                    .catch(() => undefined)
                    .finally(() => {
                      force((n) => n + 1);
                      void qc.invalidateQueries({ queryKey: ['flags'] });
                    });
                }}
              />
            ) : null}
          </Card>
        );
      })}
    </Screen>
  );
}
