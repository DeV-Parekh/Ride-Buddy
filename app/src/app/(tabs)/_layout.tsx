import { Tabs } from 'expo-router/js-tabs';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '@/design/components/Icon';
import { useTheme } from '@/design/theme';
import { fonts, touch } from '@/design/tokens';

function tabIcon(name: IconName) {
  return function TabIcon({ focused }: { focused: boolean }) {
    return <Icon name={name} size={26} tone={focused ? 'accent' : 'text2'} />;
  };
}

/** Bottom tabs with 64 dp targets (PHASE2_PLAN §2.1). */
export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const { colors: c } = useTheme();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: c.accent,
        tabBarInactiveTintColor: c.text2,
        tabBarStyle: { backgroundColor: c.surface1, borderTopColor: c.border, height: touch.ride + insets.bottom, paddingBottom: insets.bottom },
        tabBarItemStyle: { minHeight: touch.ride, paddingTop: 6 },
        tabBarLabelStyle: { fontFamily: fonts.body, fontSize: 13, fontWeight: '600' },
        sceneStyle: { backgroundColor: c.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: tabIcon('home-variant') }} />
      <Tabs.Screen name="history" options={{ title: 'History', tabBarIcon: tabIcon('history') }} />
      <Tabs.Screen name="progress" options={{ title: 'Progress', tabBarIcon: tabIcon('chart-line') }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: tabIcon('cog') }} />
    </Tabs>
  );
}
