import { useRouter, type Href } from 'expo-router';

import { useBikes, useSettings } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Card } from '@/design/components/Card';
import type { IconName } from '@/design/components/Icon';
import { ListRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { PLACEMENT_LABELS } from '@/analysis/dataQuality';
import { resolveTheme } from '@/design/theme';
import { THEME_INFO } from '@/design/tokens';

/** Settings hub (PHASE2_PLAN §2.1, research §7.11). */
export default function SettingsScreen() {
  const router = useRouter();
  const s = useSettings().data;
  const bikes = useBikes().data ?? [];
  const def = bikes.find((b) => b.isDefault);
  const rows: { title: string; subtitle?: string | undefined; icon: IconName; href: Href; testID: string }[][] = [
    [
      { title: 'Theme', subtitle: THEME_INFO[resolveTheme(s?.appTheme)].name, icon: 'palette-outline', href: '/settings/theme', testID: 'settings-theme' },
      { title: 'Units', subtitle: s?.units === 'imperial' ? 'Miles, mph, feet' : 'Kilometres, km/h, metres', icon: 'ruler', href: '/settings/units', testID: 'settings-units' },
      { title: 'Phone placement', subtitle: s ? (s.defaultPlacement === 'AUTO' ? 'Detect automatically' : PLACEMENT_LABELS[s.defaultPlacement]) : undefined, icon: 'cellphone-arrow-down', href: '/settings/placement', testID: 'settings-placement' },
      { title: 'Bikes', subtitle: def ? bikeLabel(def) : 'No bike yet', icon: 'motorbike', href: '/settings/bikes', testID: 'settings-bikes' },
      { title: 'Live screen & display', subtitle: 'Sunlight mode, screen on, haptics', icon: 'monitor-dashboard', href: '/settings/display', testID: 'settings-display' },
      { title: 'Breaks & voice prompts', subtitle: 'Break reminder, spoken prompts in the pocket', icon: 'coffee-outline', href: '/settings/breaks', testID: 'settings-breaks' },
    ],
    [
      { title: 'Recording reliability', subtitle: 'Battery guide, self-check, background GPS', icon: 'battery-heart-variant', href: '/settings/battery', testID: 'settings-battery' },
      { title: 'Emergency & crash alarm', subtitle: 'Contacts, consent, test the alarm (experimental)', icon: 'alarm-light', href: '/settings/emergency', testID: 'settings-emergency' },
      { title: 'Bike Health (OBD)', subtitle: 'Adapter, engine data, fault codes (experimental)', icon: 'engine', href: '/settings/bike-health', testID: 'settings-bike-health' },
      { title: 'Privacy & data', subtitle: 'Consents, export, delete everything', icon: 'shield-account', href: '/settings/privacy', testID: 'settings-privacy' },
      { title: 'Debug recordings', subtitle: 'Raw files, diagnostics, storage', icon: 'bug', href: '/settings/debug', testID: 'settings-debug' },
      { title: 'Feature flags', subtitle: 'What is on, off and coming soon', icon: 'flag-variant', href: '/settings/flags', testID: 'settings-flags' },
      { title: 'About', subtitle: 'Version, build, licences', icon: 'information-outline', href: '/settings/about', testID: 'settings-about' },
    ],
  ];
  return (
    <Screen testID="settings">
      <Text variant="display" accessibilityRole="header">
        Settings
      </Text>
      {rows.map((group, i) => (
        <Card key={i}>
          {group.map((r) => (
            <ListRow key={r.testID} title={r.title} subtitle={r.subtitle} icon={r.icon} onPress={() => router.push(r.href)} testID={r.testID} />
          ))}
        </Card>
      ))}
    </Screen>
  );
}
