import { Stack } from 'expo-router';

import { palettes } from '@/design/tokens';

/** Without this, entering the group (e.g. the gate redirecting from `/`) would open the alphabetically first step. */
export const unstable_settings = { initialRouteName: 'welcome' };

export default function OnboardingLayout() {
  return <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: palettes.dark.bg }, animation: 'slide_from_right' }} />;
}
