import { Stack } from 'expo-router';

import { useTheme } from '@/design/theme';

/** Without this, entering the group (e.g. the gate redirecting from `/`) would open the alphabetically first step. */
export const unstable_settings = { initialRouteName: 'welcome' };

export default function OnboardingLayout() {
  const { colors } = useTheme();
  return <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg }, animation: 'slide_from_right' }} />;
}
