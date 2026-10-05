import { QueryClientProvider } from '@tanstack/react-query';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createQueryClient } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Text } from '@/design/components/Text';
import { palettes, space } from '@/design/tokens';
import { ThemeProvider } from '@/design/theme';
import { boot } from '@/features/boot/boot';
import { RootNavigator } from '@/features/boot/RootNavigator';
import type { Services } from '@/services';
import { ServicesProvider } from '@/services/ServicesProvider';

void SplashScreen.preventAutoHideAsync().catch(() => undefined);

const queryClient = createQueryClient();


export default function RootLayout() {
  const [services, setServices] = useState<Services | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    boot().then(
      (s) => {
        if (!cancelled) setServices(s);
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        void SplashScreen.hideAsync().catch(() => undefined);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: palettes.dark.bg }}>
      <SafeAreaProvider>
        <ThemeProvider scheme="dark">
          <StatusBar style="light" />
          {services ? (
            <ServicesProvider services={services}>
              <QueryClientProvider client={queryClient}>
                <RootNavigator />
              </QueryClientProvider>
            </ServicesProvider>
          ) : error ? (
            <BootError
              message={error}
              onRetry={() => {
                setError(null);
                setAttempt((a) => a + 1);
              }}
            />
          ) : null}
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function BootError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <View style={{ flex: 1, backgroundColor: palettes.dark.bg, padding: space.lg, justifyContent: 'center', gap: space.md }}>
      <Text variant="title">Ride Buddy could not start</Text>
      <Text tone="text2">{message}</Text>
      <Text tone="text2">Your rides are still on this phone. If this keeps happening, install the latest build.</Text>
      <Button label="Try again" onPress={onRetry} />
    </View>
  );
}
