import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';

import { useSettings } from '@/data/hooks';
import { ONBOARDING_VERSION } from '@/data/settings';
import { resolveTheme } from '@/design/theme';
import { fonts, palettes } from '@/design/tokens';

import { AppThemeProvider } from './AppThemeProvider';
import { ReminderHost } from '@/features/garage/ReminderHost';
import { VoiceSyncHost } from '@/features/voice/VoiceSyncHost';

import { EngineBridgeHost } from './EngineBridgeHost';

const SETTINGS_SCREENS = ['units', 'theme', 'display', 'placement', 'bikes', 'bike/[id]', 'battery', 'reliability', 'privacy', 'debug', 'flags', 'about', 'emergency', 'bike-health', 'breaks'] as const;

/**
 * The root stack with the onboarding gate (`Stack.Protected`): until onboarding is finished only the onboarding
 * group is reachable; afterwards it is not. Flipping the setting re-routes automatically.
 */
export function RootNavigator() {
  const settings = useSettings();
  const ready = settings.data !== undefined;
  const onboarded = (settings.data?.onboardingCompletedVersion ?? 0) >= ONBOARDING_VERSION;

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => undefined);
  }, [ready]);

  if (!ready) return null;
  const theme = resolveTheme(settings.data.appTheme);
  const c = palettes[theme];
  return (
    <AppThemeProvider>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.text,
          headerTitleStyle: { fontFamily: fonts.body, fontWeight: '700' },
          contentStyle: { backgroundColor: c.bg },
          headerShadowVisible: false,
          animation: 'fade_from_bottom',
        }}
      >
        <Stack.Protected guard={!onboarded}>
          <Stack.Screen name="(onboarding)" options={{ headerShown: false }} />
        </Stack.Protected>
        <Stack.Protected guard={onboarded}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="ride/start" options={{ title: 'Start ride', presentation: 'modal' }} />
          <Stack.Screen name="ride/live" options={{ headerShown: false, gestureEnabled: false }} />
          <Stack.Screen name="ride/recover" options={{ title: 'Unfinished ride' }} />
          <Stack.Screen name="ride/[rideId]/index" options={{ title: 'Ride summary' }} />
          <Stack.Screen name="ride/[rideId]/analysis" options={{ title: 'Bike Riding Analysis' }} />
          <Stack.Screen name="ride/[rideId]/corners" options={{ title: 'Corners' }} />
          <Stack.Screen name="ride/[rideId]/corner/[index]" options={{ title: 'Corner' }} />
          <Stack.Screen name="ride/[rideId]/map" options={{ title: 'Route' }} />
          <Stack.Screen name="ride/[rideId]/same-road" options={{ title: 'Same road' }} />
          <Stack.Screen name="ride/[rideId]/journal" options={{ title: 'Journal' }} />
          <Stack.Screen name="ride/[rideId]/share" options={{ title: 'Share card' }} />
          <Stack.Screen name="garage/[bikeId]/fuel" options={{ title: 'Fuel & mileage' }} />
          <Stack.Screen name="garage/[bikeId]/care" options={{ title: 'Care & documents' }} />
          <Stack.Screen name="garage/documents" options={{ title: 'Documents' }} />
          <Stack.Screen name="self-test" options={{ title: 'Battery self-check' }} />
          <Stack.Screen name="drills/index" options={{ title: 'Braking practice' }} />
          <Stack.Screen name="drills/braking" options={{ title: 'Braking drill', gestureEnabled: false }} />
          <Stack.Screen name="drills/[sessionId]" options={{ title: 'Drill result' }} />
          {SETTINGS_SCREENS.map((name) => (
            <Stack.Screen key={name} name={`settings/${name}`} />
          ))}
        </Stack.Protected>
      </Stack>
      <EngineBridgeHost enabled={onboarded} />
      <ReminderHost enabled={onboarded} />
      <VoiceSyncHost enabled={onboarded} />
    </AppThemeProvider>
  );
}
