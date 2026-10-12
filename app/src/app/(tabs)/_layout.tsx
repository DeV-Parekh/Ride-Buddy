import { Tabs } from 'expo-router/js-tabs';

import { GameTabBar, type TabSpec } from '@/design/components/GameTabBar';
import { useTheme } from '@/design/theme';

/** Garage · Journal · Atlas · Rider (design round 4/5). Settings stays a tab route without a button; Rider opens it. */
const TABS: readonly TabSpec[] = [
  { name: 'index', label: 'Garage', icon: 'garage-variant' },
  { name: 'history', label: 'Journal', icon: 'book-open-page-variant-outline' },
  { name: 'atlas', label: 'Atlas', icon: 'map-outline' },
  { name: 'progress', label: 'Rider', icon: 'card-account-details-outline', also: ['settings'] },
];

export default function TabsLayout() {
  const { colors } = useTheme();
  return (
    <Tabs backBehavior="history" tabBar={(props) => <GameTabBar {...props} tabs={TABS} />} screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: colors.bg } }}>
      <Tabs.Screen name="index" options={{ title: 'Garage' }} />
      <Tabs.Screen name="history" options={{ title: 'Journal' }} />
      <Tabs.Screen name="atlas" options={{ title: 'Atlas' }} />
      <Tabs.Screen name="progress" options={{ title: 'Rider' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  );
}
